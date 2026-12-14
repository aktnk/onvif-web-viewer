import React, { useState } from 'react';
import type { Camera } from '../services/api';
import { deleteCamera, syncCameraTime, getApiErrorBody, getErrorMessage } from '../services/api';
import { List, ListItem, ListItemText, Button, CircularProgress, Alert, Box, Stack, IconButton, Snackbar, Chip } from '@mui/material';
import DeleteIcon from '@mui/icons-material/Delete';
import SyncIcon from '@mui/icons-material/Sync';
import VideocamIcon from '@mui/icons-material/Videocam';
import CableIcon from '@mui/icons-material/Cable';


interface CameraListProps {
  cameras: Camera[];
  loading: boolean;
  error: string | null;
  activeCameraIds: number[];
  onSelectCamera: (camera: Camera) => void;
  onCameraDeleted: (id: number) => void; // Callback to refresh the list
}

const CameraList: React.FC<CameraListProps> = ({ cameras, loading, error, activeCameraIds, onSelectCamera, onCameraDeleted }) => {
  const [syncingCameraId, setSyncingCameraId] = useState<number | null>(null);
  const [snackbarOpen, setSnackbarOpen] = useState(false);
  const [snackbarMessage, setSnackbarMessage] = useState('');

  const handleDelete = async (id: number) => {
    if (window.confirm('Are you sure you want to delete this camera?')) {
      try {
        await deleteCamera(id);
        onCameraDeleted(id); // Notify parent to refresh
      } catch (err) {
        console.error('Failed to delete camera', err);
        alert('Failed to delete camera. See console for details.');
      }
    }
  };

  const handleSyncTime = async (id: number) => {
    setSyncingCameraId(id);
    try {
      const result = await syncCameraTime(id);
      setSnackbarMessage(result.message || 'Camera time synchronized successfully');
      setSnackbarOpen(true);
    } catch (err) {
      console.error('Failed to sync camera time', err);
      const errorMessage = getApiErrorBody(err)?.error || getErrorMessage(err) || 'Failed to sync camera time';
      setSnackbarMessage(`Error: ${errorMessage}`);
      setSnackbarOpen(true);
    } finally {
      setSyncingCameraId(null);
    }
  };

  const handleCloseSnackbar = () => {
    setSnackbarOpen(false);
  };

  if (loading) {
    return <CircularProgress />;
  }

  if (error) {
    return <Alert severity="error">{error}</Alert>;
  }

  return (
    <Box sx={{ mb: 4 }}>
      <List>
        {cameras.length === 0 ? (
          <ListItem>
            <ListItemText primary="No cameras found. Click 'Add Camera' to get started." />
          </ListItem>
        ) : (
          cameras.map((camera) => {
            const isActive = activeCameraIds.includes(camera.id);
            const isOnvif = camera.type === 'onvif';

            // Build secondary text based on camera type
            const secondaryText = isOnvif
              ? `${camera.host}:${camera.port}`
              : `rtsp://${camera.host}:${camera.port}${camera.stream_path || '/'}`;

            return (
              <ListItem
                key={camera.id}
                secondaryAction={
                  <Stack direction="row" spacing={1}>
                    <Button
                      variant="contained"
                      color={isActive ? "secondary" : "primary"}
                      onClick={() => onSelectCamera(camera)}
                    >
                      {isActive ? 'Stop Stream' : 'View Stream'}
                    </Button>
                    {/* Only show Sync button for ONVIF cameras */}
                    {isOnvif && (
                      <IconButton
                        edge="end"
                        aria-label="sync time"
                        onClick={() => handleSyncTime(camera.id)}
                        disabled={syncingCameraId === camera.id}
                        title="Sync camera time with server"
                      >
                        {syncingCameraId === camera.id ? (
                          <CircularProgress size={24} />
                        ) : (
                          <SyncIcon />
                        )}
                      </IconButton>
                    )}
                    <IconButton
                      edge="end"
                      aria-label="delete"
                      onClick={() => handleDelete(camera.id)}
                      color="error"
                    >
                      <DeleteIcon />
                    </IconButton>
                  </Stack>
                }
              >
                <Stack direction="row" spacing={1} alignItems="center">
                  <Chip
                    icon={isOnvif ? <VideocamIcon /> : <CableIcon />}
                    label={isOnvif ? 'ONVIF' : 'RTSP'}
                    size="small"
                    color={isOnvif ? 'primary' : 'secondary'}
                  />
                  <ListItemText
                    primary={camera.name}
                    secondary={secondaryText}
                  />
                </Stack>
              </ListItem>
            );
          })
        )}
      </List>
      <Snackbar
        open={snackbarOpen}
        autoHideDuration={4000}
        onClose={handleCloseSnackbar}
        message={snackbarMessage}
      />
    </Box>
  );
};

export default CameraList;
