const express = require('express');
const router = express.Router();
const db = require('../db/db');
const { testConnection } = require('../services/onvifService');
const { startStream, stopStream } = require('../services/streamService');
const { startRecording, stopRecording } = require('../services/recordingService');
const { discoverDevices } = require('../services/discoveryService');
const { getCameraTime, syncCameraTime } = require('../services/timeSyncService');
const { checkPTZCapability, movePTZ, stopPTZ } = require('../services/ptzService');
const onvif = require('onvif');

// GET /api/cameras - List all cameras
router.get('/', async (req, res) => {
  try {
    const cameras = await db('cameras').select('*');
    res.json(cameras);
  } catch (error) {
    console.error('Database error:', error);
    res.status(500).json({ error: 'Database error while fetching cameras.' });
  }
});

// GET /api/cameras/discover - Discover ONVIF cameras on the network
// Query params (all optional):
//   mode: 'auto' (default: multicast, then subnet scan if nothing answered) | 'multicast' | 'scan'
//   subnet, start, end: scan only <subnet>.<start>-<end> (e.g. subnet=10.0.5&start=1&end=254)
router.get('/discover', async (req, res) => {
    const { subnet } = req.query;
    const mode = req.query.mode || (subnet ? 'scan' : 'auto');

    if (!['auto', 'multicast', 'scan'].includes(mode)) {
        return res.status(400).json({ error: 'Invalid mode. Must be "auto", "multicast" or "scan".' });
    }
    if (subnet !== undefined) {
        const octets = String(subnet).split('.');
        const valid = octets.length === 3 && octets.every(o => /^\d{1,3}$/.test(o) && parseInt(o, 10) <= 255);
        if (!valid) {
            return res.status(400).json({ error: 'Invalid subnet. Expected the first three octets, e.g. "192.168.0".' });
        }
    }
    const start = req.query.start !== undefined ? Number(req.query.start) : 1;
    const end = req.query.end !== undefined ? Number(req.query.end) : 254;
    if (!(Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end <= 254 && start <= end)) {
        return res.status(400).json({ error: 'Invalid range. start and end must satisfy 1 <= start <= end <= 254.' });
    }

    console.log(`[Discovery] Starting discovery (mode: ${mode})...`);

    try {
        const { devices, method } = await discoverDevices({
            mode,
            subnet,
            start,
            end,
            onProgress: (progress) => {
                if (progress.scanned % 50 === 0 || progress.percentage === 100) {
                    console.log(`[Discovery] Progress: ${progress.percentage}% (${progress.scanned}/${progress.total}), Found: ${progress.found}`);
                }
            }
        });

        res.json({ devices, method });
    } catch (error) {
        console.error('[Discovery] Error during discovery:', error);
        res.status(500).json({ error: 'Failed to discover cameras', message: error.message });
    }
});

// POST /api/cameras - Add a new camera
router.post('/', async (req, res) => {
    const { name, host, port, user, pass, xaddr, type, stream_path } = req.body;

    if (!name || !host) {
        return res.status(400).json({ error: 'Missing required fields: name, host' });
    }

    const cameraType = type || 'onvif'; // Default to onvif for backward compatibility

    // Validate camera type
    if (!['onvif', 'rtsp'].includes(cameraType)) {
        return res.status(400).json({ error: 'Invalid camera type. Must be "onvif" or "rtsp".' });
    }

    try {
        // Test connection only for ONVIF cameras
        if (cameraType === 'onvif') {
            await testConnection({ host, port, user, pass, xaddr });
        }
        // For RTSP cameras, we skip the connection test (will fail when stream starts if invalid)

        // Save to the database
        const cameraData = { name, host, port, user, pass, type: cameraType };
        if (cameraType === 'onvif' && xaddr) {
            cameraData.xaddr = xaddr;
        }
        if (cameraType === 'rtsp' && stream_path) {
            cameraData.stream_path = stream_path;
        }

        const [newCamera] = await db('cameras').insert(cameraData).returning('*');
        res.status(201).json(newCamera);

    } catch (error) {
        console.error('Error adding camera:', error);

        // Differentiate between a camera connection error and other internal errors
        if (error.message.startsWith('Failed to connect')) {
            return res.status(400).json({ message: `Camera connection failed. Please check host, port, and credentials. Details: ${error.message}` });
        }

        // Handle potential unique constraint violation (e.g., host already exists)
        if (error.code === 'SQLITE_CONSTRAINT') {
            return res.status(409).json({ message: `A camera with host '${host}' already exists.` });
        }

        return res.status(500).json({ message: 'An internal server error occurred while adding the camera.' });
    }
});

// PUT /api/cameras/:id - Update a camera
router.put('/:id', async (req, res) => {
    const { id } = req.params;
    const updates = req.body;

    // Define allowed fields for update (whitelist)
    const ALLOWED_UPDATE_FIELDS = ['name', 'host', 'port', 'user', 'pass', 'xaddr'];
    const CONNECTION_FIELDS = ['host', 'port', 'user', 'pass', 'xaddr'];

    // Validate and filter allowed fields
    const allowedUpdates = {};
    const invalidFields = [];

    for (const [key, value] of Object.entries(updates)) {
        if (ALLOWED_UPDATE_FIELDS.includes(key)) {
            // Type validation for each field
            switch (key) {
                case 'name':
                case 'host':
                case 'user':
                case 'pass':
                case 'xaddr':
                    if (typeof value !== 'string') {
                        return res.status(400).json({
                            error: `Field '${key}' must be a string.`
                        });
                    }
                    // Don't allow empty strings for required fields
                    if ((key === 'name' || key === 'host') && value.trim() === '') {
                        return res.status(400).json({
                            error: `Field '${key}' cannot be empty.`
                        });
                    }
                    allowedUpdates[key] = value;
                    break;

                case 'port':
                    const port = Number(value);
                    if (!Number.isInteger(port) || port < 1 || port > 65535) {
                        return res.status(400).json({
                            error: 'Port must be an integer between 1 and 65535.'
                        });
                    }
                    allowedUpdates[key] = port;
                    break;

                default:
                    // Should not reach here, but handle defensively
                    invalidFields.push(key);
            }
        } else {
            invalidFields.push(key);
        }
    }

    // Report invalid fields if any
    if (invalidFields.length > 0) {
        return res.status(400).json({
            error: `Invalid or disallowed fields: ${invalidFields.join(', ')}`
        });
    }

    // Check if there are any valid updates
    if (Object.keys(allowedUpdates).length === 0) {
        return res.status(400).json({ error: 'No valid update fields provided.' });
    }

    try {
        // Fetch the current camera data
        const currentCamera = await db('cameras').where({ id: Number(id) }).first();

        if (!currentCamera) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        // Check if connection-related fields are being updated
        const isConnectionUpdate = CONNECTION_FIELDS.some(field =>
            allowedUpdates.hasOwnProperty(field)
        );

        if (isConnectionUpdate) {
            // Merge current camera data with updates to test connection
            const testConfig = {
                host: allowedUpdates.host ?? currentCamera.host,
                port: allowedUpdates.port ?? currentCamera.port,
                user: allowedUpdates.user ?? currentCamera.user,
                pass: allowedUpdates.pass ?? currentCamera.pass,
                xaddr: allowedUpdates.xaddr ?? currentCamera.xaddr
            };

            // Test the new connection configuration
            try {
                await testConnection(testConfig);
            } catch (error) {
                console.error('Connection test failed during update:', error);
                return res.status(400).json({
                    error: 'Failed to connect to camera with updated credentials.',
                    details: error.message
                });
            }
        }

        // Perform the update
        const count = await db('cameras').where({ id: Number(id) }).update(allowedUpdates);

        if (count === 0) {
            // This should not happen since we already checked, but handle defensively
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        // Fetch and return the updated camera
        const updatedCamera = await db('cameras').where({ id: Number(id) }).first();
        res.json(updatedCamera);

    } catch (error) {
        console.error(`Error updating camera ${id}:`, error);
        res.status(500).json({ error: 'An internal server error occurred while updating the camera.' });
    }
});

// DELETE /api/cameras/:id - Delete a camera
router.delete('/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const count = await db('cameras').where({ id: Number(id) }).del();

        if (count === 0) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        res.status(204).send(); // 204 No Content

    } catch (error) {
        console.error(`Error deleting camera ${id}:`, error);
        res.status(500).json({ error: 'An internal server error occurred while deleting the camera.' });
    }
});


// POST /api/cameras/:id/stream/start - Start a stream
router.post('/:id/stream/start', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await startStream(Number(id));
        // Respond immediately. The HLS player on the frontend is responsible for polling the playlist.
        res.json(result);
    } catch (error) {
        console.error(`Error starting stream for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// POST /api/cameras/:id/stream/stop - Stop a stream
router.post('/:id/stream/stop', (req, res) => {
    const { id } = req.params;
    try {
        const result = stopStream(Number(id));
        res.json(result);
    } catch (error) {
        console.error(`Error stopping stream for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// POST /api/cameras/:id/recording/start - Start recording
router.post('/:id/recording/start', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await startRecording(Number(id));
        res.json(result);
    } catch (error) {
        console.error(`Error starting recording for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// POST /api/cameras/:id/recording/stop - Stop recording
router.post('/:id/recording/stop', (req, res) => {
    const { id } = req.params;
    try {
        const result = stopRecording(Number(id));
        res.json(result);
    } catch (error) {
        console.error(`Error stopping recording for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// GET /api/cameras/:id/time - Get camera's current time
router.get('/:id/time', async (req, res) => {
    const { id } = req.params;
    try {
        const camera = await db('cameras').where({ id: Number(id) }).first();

        if (!camera) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        const timeInfo = await getCameraTime({
            host: camera.host,
            port: camera.port,
            user: camera.user,
            pass: camera.pass,
            xaddr: camera.xaddr
        });

        res.json(timeInfo);
    } catch (error) {
        console.error(`Error getting time for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// POST /api/cameras/:id/sync-time - Synchronize camera time with server time
router.post('/:id/sync-time', async (req, res) => {
    const { id } = req.params;
    try {
        const camera = await db('cameras').where({ id: Number(id) }).first();

        if (!camera) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        const result = await syncCameraTime({
            host: camera.host,
            port: camera.port,
            user: camera.user,
            pass: camera.pass,
            xaddr: camera.xaddr
        });

        res.json(result);
    } catch (error) {
        console.error(`Error syncing time for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// GET /api/cameras/:id/ptz/capabilities - Check PTZ capabilities
router.get('/:id/ptz/capabilities', async (req, res) => {
    const { id } = req.params;
    try {
        const camera = await db('cameras').where({ id: Number(id) }).first();

        if (!camera) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        const result = await checkPTZCapability({
            host: camera.host,
            port: camera.port,
            user: camera.user,
            pass: camera.pass,
            xaddr: camera.xaddr
        });

        res.json(result);
    } catch (error) {
        console.error(`Error checking PTZ capability for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// POST /api/cameras/:id/ptz/move - Move camera PTZ
router.post('/:id/ptz/move', async (req, res) => {
    const { id } = req.params;
    const { x, y, zoom, timeout } = req.body;

    try {
        const camera = await db('cameras').where({ id: Number(id) }).first();

        if (!camera) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        const result = await movePTZ(
            {
                host: camera.host,
                port: camera.port,
                user: camera.user,
                pass: camera.pass,
                xaddr: camera.xaddr
            },
            { x, y, zoom, timeout }
        );

        res.json(result);
    } catch (error) {
        console.error(`Error moving PTZ for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// POST /api/cameras/:id/ptz/stop - Stop PTZ movement
router.post('/:id/ptz/stop', async (req, res) => {
    const { id } = req.params;
    const { panTilt, zoom } = req.body;

    try {
        const camera = await db('cameras').where({ id: Number(id) }).first();

        if (!camera) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        const result = await stopPTZ(
            {
                host: camera.host,
                port: camera.port,
                user: camera.user,
                pass: camera.pass,
                xaddr: camera.xaddr
            },
            { panTilt, zoom }
        );

        res.json(result);
    } catch (error) {
        console.error(`Error stopping PTZ for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// GET /api/cameras/:id/capabilities - Get camera capabilities based on type
router.get('/:id/capabilities', async (req, res) => {
    const { id } = req.params;

    try {
        const camera = await db('cameras').where({ id: Number(id) }).first();

        if (!camera) {
            return res.status(404).json({ error: `Camera with ID ${id} not found.` });
        }

        const capabilities = {
            streaming: true,
            recording: true,
            thumbnails: true,
            ptz: false,
            discovery: false,
            timeSync: false,
            remoteAccess: true
        };

        // ONVIF cameras have additional capabilities
        if (camera.type === 'onvif') {
            capabilities.discovery = true;
            capabilities.timeSync = true;

            // Check PTZ capability asynchronously (don't wait for it)
            try {
                const ptzResult = await checkPTZCapability({
                    host: camera.host,
                    port: camera.port,
                    user: camera.user,
                    pass: camera.pass,
                    xaddr: camera.xaddr
                });
                capabilities.ptz = ptzResult.supported;
            } catch (err) {
                console.error(`Error checking PTZ for camera ${id}:`, err);
                // Keep ptz as false if check fails
            }
        }

        res.json(capabilities);
    } catch (error) {
        console.error(`Error getting capabilities for camera ${id}:`, error);
        res.status(500).json({ error: error.message });
    }
});


module.exports = router;
