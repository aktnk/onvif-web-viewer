const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');
const sax = require('sax');

const WS_DISCOVERY_PORT = 3702;
const WS_DISCOVERY_MULTICAST_ADDRESS = '239.255.255.250';

// WS-Discovery namespaces: ONVIF uses the 2005/04 draft, WS-Discovery 1.1 is accepted too.
const WSD_NAMESPACES = new Set([
    'http://schemas.xmlsoap.org/ws/2005/04/discovery',
    'http://docs.oasis-open.org/ws-dd/ns/discovery/2009/01',
]);
const WSA_NAMESPACES = new Set([
    'http://schemas.xmlsoap.org/ws/2004/08/addressing',
    'http://www.w3.org/2005/08/addressing',
]);

const ONVIF_SCOPE_NAME = 'onvif://www.onvif.org/name/';
const ONVIF_SCOPE_HARDWARE = 'onvif://www.onvif.org/hardware/';

// Unicast scan limits
const MAX_SUBNET_PREFIX_TO_SCAN = 22; // up to 1022 hosts per interface
const MAX_SCAN_HOSTS = 2048;          // across all interfaces
const SCAN_CONCURRENCY = 50;

/**
 * Creates a WS-Discovery probe message for ONVIF devices
 */
function createProbeMessage(messageId = crypto.randomUUID()) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Envelope xmlns="http://www.w3.org/2003/05/soap-envelope" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
    <Header>
        <wsa:MessageID xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">urn:uuid:${messageId}</wsa:MessageID>
        <wsa:To xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">urn:schemas-xmlsoap-org:ws:2005:04:discovery</wsa:To>
        <wsa:Action xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</wsa:Action>
    </Header>
    <Body>
        <Probe xmlns="http://schemas.xmlsoap.org/ws/2005/04/discovery">
            <Types>dn:NetworkVideoTransmitter</Types>
            <Scopes />
        </Probe>
    </Body>
</Envelope>`;
}

/**
 * Extract the ProbeMatch entries of a WS-Discovery ProbeMatches message.
 *
 * Elements are matched by namespace URI and local name, so any namespace
 * prefix (or a default namespace) is accepted.
 *
 * @param {string} xmlString
 * @returns {Array<{xaddrs: string[], scopes: string[], endpoint: string|null}>}
 *          Empty when the message is not valid XML or has no ProbeMatch.
 */
function parseProbeMatches(xmlString) {
    const parser = sax.parser(true, { xmlns: true, trim: false });
    const stack = [];
    const matches = [];
    let current = null;
    let text = '';

    const isWsd = node => WSD_NAMESPACES.has(node.uri);
    const isWsa = node => WSA_NAMESPACES.has(node.uri);
    const parentIs = (local, check) => {
        const parent = stack[stack.length - 2];
        return parent && parent.local === local && check(parent);
    };

    parser.onopentag = node => {
        stack.push({ local: node.local, uri: node.uri });
        text = '';
        if (node.local === 'ProbeMatch' && isWsd(node)) {
            current = { xaddrs: [], scopes: [], endpoint: null };
        }
    };
    parser.ontext = chunk => { text += chunk; };
    parser.oncdata = chunk => { text += chunk; };
    parser.onclosetag = () => {
        const node = stack[stack.length - 1];
        if (current) {
            const value = text.trim();
            if (node.local === 'XAddrs' && isWsd(node)) {
                current.xaddrs.push(...value.split(/\s+/).filter(Boolean));
            } else if (node.local === 'Scopes' && isWsd(node)) {
                current.scopes.push(...value.split(/\s+/).filter(Boolean));
            } else if (node.local === 'Address' && isWsa(node) && parentIs('EndpointReference', isWsa)) {
                current.endpoint = value || null;
            } else if (node.local === 'ProbeMatch' && isWsd(node)) {
                matches.push(current);
                current = null;
            }
        }
        stack.pop();
        text = '';
    };
    parser.onerror = err => { throw err; };

    try {
        parser.write(xmlString).close();
    } catch (err) {
        return [];
    }
    return matches;
}

/**
 * Pick the service URL to use from the XAddrs list.
 * Prefers http(s) URLs with an IPv4 host, since cameras are added by IPv4 address.
 */
function selectXAddr(xaddrs) {
    const urls = [];
    for (const raw of xaddrs) {
        try {
            const url = new URL(raw);
            if (url.protocol === 'http:' || url.protocol === 'https:') urls.push(url);
        } catch (err) {
            // Not a URL: ignore
        }
    }
    const isIPv4 = host => /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    return urls.find(url => isIPv4(url.hostname)) || urls[0] || null;
}

function findScope(scopes, prefix) {
    const scope = scopes.find(s => s.startsWith(prefix));
    if (!scope) return null;
    const value = scope.slice(prefix.length);
    try {
        return decodeURIComponent(value);
    } catch (err) {
        return value;
    }
}

/**
 * Parse an ONVIF probe response into discovered devices.
 * @param {string} xmlString
 * @returns {Array<Object>} Devices; empty when nothing usable was found
 */
function parseProbeResponse(xmlString) {
    const devices = [];
    for (const match of parseProbeMatches(xmlString)) {
        const url = selectXAddr(match.xaddrs);
        if (!url) continue;

        const address = url.hostname;
        const port = url.port ? parseInt(url.port, 10) : (url.protocol === 'https:' ? 443 : 80);
        devices.push({
            address,
            port,
            name: findScope(match.scopes, ONVIF_SCOPE_NAME) || 'Unknown Camera',
            manufacturer: findScope(match.scopes, ONVIF_SCOPE_HARDWARE) || 'Unknown',
            xaddr: url.href,
            hostname: address,
        });
    }
    return devices;
}

function deviceKey(device) {
    return `${device.address}:${device.port}`;
}

/**
 * Probe a single IP address (unicast WS-Discovery)
 * @returns {Promise<Object|null>} The first device in the response, or null
 */
function probeIP(ip, port = WS_DISCOVERY_PORT, timeout = 2000) {
    return new Promise((resolve) => {
        const socket = dgram.createSocket('udp4');
        const buffer = Buffer.from(createProbeMessage());
        let finished = false;
        let timer = null;

        const finish = (device) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            socket.close();
            resolve(device);
        };

        socket.on('message', (msg) => {
            const [device] = parseProbeResponse(msg.toString());
            if (device) finish(device);
        });
        socket.on('error', () => finish(null));

        socket.bind(() => {
            socket.send(buffer, 0, buffer.length, port, ip, (err) => {
                if (err) finish(null);
            });
            timer = setTimeout(() => finish(null), timeout);
        });
    });
}

/**
 * List the non-internal IPv4 interfaces of this host
 * @returns {Array<{name: string, address: string, netmask: string}>}
 */
function listIPv4Interfaces() {
    const result = [];
    for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
        // Skip docker bridges: cameras are not on them
        if (name.startsWith('docker')) continue;
        for (const iface of addresses || []) {
            if (iface.internal || (iface.family !== 'IPv4' && iface.family !== 4)) continue;
            result.push({ name, address: iface.address, netmask: iface.netmask });
        }
    }
    return result;
}

/**
 * Send a multicast WS-Discovery probe on each interface and collect responses.
 * @param {Object} options
 * @param {number} options.timeout - How long to wait for responses (ms)
 * @param {string[]} options.interfaceAddresses - Local addresses to send from
 * @param {string} options.address - Destination (multicast group)
 * @param {number} options.port - Destination port
 * @returns {Promise<Array>} Discovered devices, de-duplicated
 */
async function multicastProbe(options = {}) {
    const timeout = options.timeout || 3000;
    const address = options.address || WS_DISCOVERY_MULTICAST_ADDRESS;
    const port = options.port || WS_DISCOVERY_PORT;
    const interfaceAddresses = options.interfaceAddresses
        || listIPv4Interfaces().map(iface => iface.address);
    const isMulticast = address === WS_DISCOVERY_MULTICAST_ADDRESS;

    const found = new Map();
    const buffer = Buffer.from(createProbeMessage());

    // With no usable interface, let the OS pick one
    const sources = interfaceAddresses.length > 0 ? interfaceAddresses : [undefined];

    await Promise.all(sources.map(localAddress => new Promise((resolve) => {
        const socket = dgram.createSocket('udp4');
        let timer = null;
        let closed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            clearTimeout(timer);
            socket.close();
            resolve();
        };

        socket.on('message', (msg) => {
            for (const device of parseProbeResponse(msg.toString())) {
                const key = deviceKey(device);
                if (!found.has(key)) {
                    console.log(`[Discovery] Found device at ${key} (multicast)`);
                    found.set(key, device);
                }
            }
        });
        socket.on('error', (err) => {
            console.warn(`[Discovery] Multicast probe failed on ${localAddress || 'default interface'}: ${err.message}`);
            close();
        });

        socket.bind({ address: localAddress, port: 0 }, () => {
            try {
                if (isMulticast && localAddress) socket.setMulticastInterface(localAddress);
            } catch (err) {
                console.warn(`[Discovery] Cannot use ${localAddress} for multicast: ${err.message}`);
                close();
                return;
            }
            socket.send(buffer, 0, buffer.length, port, address, (err) => {
                if (err) {
                    console.warn(`[Discovery] Multicast probe failed on ${localAddress || 'default interface'}: ${err.message}`);
                    close();
                }
            });
            timer = setTimeout(close, timeout);
        });
    })));

    return [...found.values()];
}

function ipToInt(ip) {
    return ip.split('.').reduce((acc, octet) => (acc * 256) + parseInt(octet, 10), 0);
}

function intToIp(value) {
    return [24, 16, 8, 0].map(shift => Math.floor(value / 2 ** shift) % 256).join('.');
}

function prefixLength(netmask) {
    return netmask.split('.')
        .map(octet => parseInt(octet, 10).toString(2).replace(/0/g, '').length)
        .reduce((a, b) => a + b, 0);
}

/**
 * Compute the IP ranges to scan from the host's interfaces.
 *
 * Each interface's own subnet is scanned (any address range, not only
 * 192.168/16). Subnets larger than /22 (e.g. 10.0.0.0/8) are too big to
 * scan one address at a time, so only the /24 around the interface is used.
 *
 * @param {Array<{name: string, address: string, netmask: string}>} interfaces
 * @returns {Array<{start: string, end: string, label: string}>}
 */
function getScanRanges(interfaces = listIPv4Interfaces()) {
    const ranges = new Map();
    for (const iface of interfaces) {
        let prefix = prefixLength(iface.netmask);
        if (prefix > 30) continue; // point-to-point / single host: nothing to scan
        if (prefix < MAX_SUBNET_PREFIX_TO_SCAN) {
            console.log(`[Discovery] ${iface.name} is a /${prefix} network; scanning only the /24 around ${iface.address}`);
            prefix = 24;
        }
        const size = 2 ** (32 - prefix);
        const network = Math.floor(ipToInt(iface.address) / size) * size;
        const start = intToIp(network + 1);
        const end = intToIp(network + size - 2);
        const key = `${start}-${end}`;
        if (!ranges.has(key)) {
            ranges.set(key, { start, end, label: `${intToIp(network)}/${prefix} (${iface.name})` });
        }
    }
    return [...ranges.values()];
}

/**
 * Probe every address in the given ranges (unicast WS-Discovery).
 * @param {Object} options
 * @param {string} options.subnet - Optional /24 base (e.g. '10.0.5'), scanned from start to end
 * @param {number} options.start - First host of options.subnet (default 1)
 * @param {number} options.end - Last host of options.subnet (default 254)
 * @param {Array} options.ranges - Ranges as returned by getScanRanges (default: local interfaces)
 * @param {number} options.port - Destination port (default 3702)
 * @param {number} options.timeout - Per-address timeout (ms)
 * @param {Function} options.onProgress - Progress callback
 * @returns {Promise<Array>} Discovered devices
 */
async function scanSubnet(options = {}) {
    const onProgress = options.onProgress || (() => {});
    const ranges = options.subnet
        ? [{
            start: `${options.subnet}.${options.start || 1}`,
            end: `${options.subnet}.${options.end || 254}`,
            label: `${options.subnet}.${options.start || 1}-${options.end || 254}`,
        }]
        : (options.ranges || getScanRanges());

    const ips = [];
    for (const range of ranges) {
        console.log(`[Discovery] Scanning ${range.label}`);
        for (let n = ipToInt(range.start); n <= ipToInt(range.end); n++) {
            ips.push(intToIp(n));
        }
    }
    if (ips.length > MAX_SCAN_HOSTS) {
        console.warn(`[Discovery] ${ips.length} addresses to scan; limiting to the first ${MAX_SCAN_HOSTS}`);
        ips.length = MAX_SCAN_HOSTS;
    }

    const found = new Map();
    const total = ips.length;
    let scanned = 0;
    let next = 0;

    const worker = async () => {
        while (next < ips.length) {
            const ip = ips[next++];
            const device = await probeIP(ip, options.port, options.timeout);
            scanned++;
            if (device && !found.has(deviceKey(device))) {
                console.log(`[Discovery] Found device at ${deviceKey(device)}`);
                found.set(deviceKey(device), device);
            }
            onProgress({
                scanned,
                total,
                percentage: Math.round((scanned / total) * 100),
                currentIP: ip,
                found: found.size,
            });
        }
    };

    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, ips.length) }, worker));

    console.log(`[Discovery] Subnet scan complete. Found ${found.size} device(s).`);
    return [...found.values()];
}

/**
 * Discover ONVIF cameras.
 * @param {Object} options
 * @param {'auto'|'multicast'|'scan'} options.mode
 *        auto: multicast probe, then a subnet scan if nothing answered (default)
 *        multicast: multicast probe only (a few seconds)
 *        scan: unicast probe of every address in the subnet(s)
 * Other options are passed to multicastProbe / scanSubnet.
 * @returns {Promise<{devices: Array, method: 'multicast'|'scan'}>}
 */
async function discoverDevices(options = {}) {
    const mode = options.mode || 'auto';

    if (mode !== 'scan') {
        console.log('[Discovery] Sending multicast probe...');
        const devices = await multicastProbe(options);
        console.log(`[Discovery] Multicast probe found ${devices.length} device(s).`);
        if (devices.length > 0 || mode === 'multicast') {
            return { devices, method: 'multicast' };
        }
        console.log('[Discovery] No response to multicast probe; falling back to subnet scan.');
    }

    return { devices: await scanSubnet(options), method: 'scan' };
}

module.exports = {
    discoverDevices,
    multicastProbe,
    scanSubnet,
    probeIP,
    getScanRanges,
    listIPv4Interfaces,
    parseProbeResponse,
    parseProbeMatches,
};
