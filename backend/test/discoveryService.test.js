const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');

const {
    parseProbeResponse,
    getScanRanges,
    probeIP,
    multicastProbe,
    scanSubnet,
    discoverDevices,
} = require('../src/services/discoveryService');

const WSD = 'http://schemas.xmlsoap.org/ws/2005/04/discovery';
const WSA = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';

/** Build a ProbeMatches response using the given namespace prefix for WS-Discovery elements */
function probeMatches(matches, prefix = 'wsdd') {
    const p = prefix ? `${prefix}:` : '';
    const nsDecl = prefix ? `xmlns:${prefix}="${WSD}"` : `xmlns="${WSD}"`;
    const body = matches.map(m => `
        <${p}ProbeMatch>
            <wsa:EndpointReference><wsa:Address>${m.endpoint || 'urn:uuid:1'}</wsa:Address></wsa:EndpointReference>
            <${p}Types>dn:NetworkVideoTransmitter</${p}Types>
            <${p}Scopes>${m.scopes || ''}</${p}Scopes>
            <${p}XAddrs>${m.xaddrs}</${p}XAddrs>
        </${p}ProbeMatch>`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="${WSA}" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
    <SOAP-ENV:Body>
        <${p}ProbeMatches ${nsDecl}>${body}
        </${p}ProbeMatches>
    </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;
}

const CAMERA = {
    xaddrs: 'http://192.168.0.20:8000/onvif/device_service',
    scopes: 'onvif://www.onvif.org/type/video_encoder onvif://www.onvif.org/name/Front%20Door onvif://www.onvif.org/hardware/IPC-123',
};

describe('parseProbeResponse', () => {
    const expected = {
        address: '192.168.0.20',
        port: 8000,
        name: 'Front Door',
        manufacturer: 'IPC-123',
        xaddr: 'http://192.168.0.20:8000/onvif/device_service',
        hostname: '192.168.0.20',
    };

    test('parses the usual wsdd: prefix', () => {
        assert.deepEqual(parseProbeResponse(probeMatches([CAMERA], 'wsdd')), [expected]);
    });

    test('accepts any namespace prefix (issue #9)', () => {
        assert.deepEqual(parseProbeResponse(probeMatches([CAMERA], 'd')), [expected]);
        assert.deepEqual(parseProbeResponse(probeMatches([CAMERA], 'lol123')), [expected]);
    });

    test('accepts a default namespace without prefix', () => {
        assert.deepEqual(parseProbeResponse(probeMatches([CAMERA], '')), [expected]);
    });

    test('accepts the WS-Discovery 1.1 namespace', () => {
        const xml = probeMatches([CAMERA]).replace(WSD, 'http://docs.oasis-open.org/ws-dd/ns/discovery/2009/01');
        assert.deepEqual(parseProbeResponse(xml), [expected]);
    });

    test('ignores elements with the right name in another namespace', () => {
        const xml = probeMatches([CAMERA]).replace(WSD, 'http://example.com/not-discovery');
        assert.deepEqual(parseProbeResponse(xml), []);
    });

    test('picks the IPv4 http URL when XAddrs lists several', () => {
        const [device] = parseProbeResponse(probeMatches([{
            ...CAMERA,
            xaddrs: 'http://[fe80::1]/onvif/device_service http://10.1.2.3/onvif/device_service',
        }]));
        assert.equal(device.address, '10.1.2.3');
        assert.equal(device.port, 80);
        assert.equal(device.xaddr, 'http://10.1.2.3/onvif/device_service');
    });

    test('uses port 443 for https without explicit port', () => {
        const [device] = parseProbeResponse(probeMatches([{ xaddrs: 'https://172.16.0.9/onvif/device_service' }]));
        assert.equal(device.port, 443);
        assert.equal(device.name, 'Unknown Camera');
        assert.equal(device.manufacturer, 'Unknown');
    });

    test('returns every ProbeMatch in one message', () => {
        const devices = parseProbeResponse(probeMatches([CAMERA, { xaddrs: 'http://192.168.0.21/onvif/device_service' }]));
        assert.deepEqual(devices.map(d => d.address), ['192.168.0.20', '192.168.0.21']);
    });

    test('keeps a scope value that is not valid percent-encoding', () => {
        const [device] = parseProbeResponse(probeMatches([{ ...CAMERA, scopes: 'onvif://www.onvif.org/name/100%' }]));
        assert.equal(device.name, '100%');
    });

    test('returns nothing for invalid XML, non-matches and missing XAddrs', () => {
        assert.deepEqual(parseProbeResponse('not xml'), []);
        assert.deepEqual(parseProbeResponse(probeMatches([CAMERA]).slice(0, 200)), []);
        assert.deepEqual(parseProbeResponse(`<Envelope xmlns="http://www.w3.org/2003/05/soap-envelope"><Body><Probe xmlns="${WSD}"/></Body></Envelope>`), []);
        assert.deepEqual(parseProbeResponse(probeMatches([{ xaddrs: '' }])), []);
        assert.deepEqual(parseProbeResponse(probeMatches([{ xaddrs: 'not-a-url' }])), []);
    });
});

describe('getScanRanges', () => {
    const iface = (address, netmask, name = 'eth0') => ({ name, address, netmask });

    test('scans a /24 on 192.168/16', () => {
        assert.deepEqual(getScanRanges([iface('192.168.0.56', '255.255.255.0')]),
            [{ start: '192.168.0.1', end: '192.168.0.254', label: '192.168.0.0/24 (eth0)' }]);
    });

    test('supports 10.0.0.0/8 and 172.16.0.0/12 (issue #10)', () => {
        const ranges = getScanRanges([
            iface('10.1.2.3', '255.255.255.0', 'a'),
            iface('172.20.1.5', '255.255.252.0', 'b'),
        ]);
        assert.deepEqual(ranges.map(r => [r.start, r.end]), [
            ['10.1.2.1', '10.1.2.254'],
            ['172.20.0.1', '172.20.3.254'],
        ]);
    });

    test('limits subnets larger than /22 to the /24 around the interface', () => {
        const ranges = getScanRanges([iface('10.20.30.40', '255.0.0.0'), iface('172.16.5.9', '255.255.240.0')]);
        assert.deepEqual(ranges.map(r => [r.start, r.end]), [
            ['10.20.30.1', '10.20.30.254'],
            ['172.16.5.1', '172.16.5.254'],
        ]);
    });

    test('skips single-host interfaces and merges duplicates', () => {
        const ranges = getScanRanges([
            iface('100.64.0.1', '255.255.255.255'),
            iface('192.168.1.10', '255.255.255.0', 'wifi'),
            iface('192.168.1.11', '255.255.255.0', 'eth'),
        ]);
        assert.equal(ranges.length, 1);
        assert.equal(ranges[0].start, '192.168.1.1');
    });
});

describe('probing a fake camera over UDP', () => {
    let camera;
    let cameraPort;
    let silent;
    let silentPort;
    let probesReceived = 0;

    before(async () => {
        camera = dgram.createSocket('udp4');
        camera.on('message', (msg, rinfo) => {
            probesReceived++;
            assert.match(msg.toString(), /NetworkVideoTransmitter/);
            // Answer twice, as devices on several interfaces do, to check de-duplication
            const reply = Buffer.from(probeMatches([CAMERA], 'd'));
            camera.send(reply, rinfo.port, rinfo.address);
            camera.send(reply, rinfo.port, rinfo.address);
        });
        await new Promise(resolve => camera.bind(0, '0.0.0.0', resolve));
        cameraPort = camera.address().port;

        silent = dgram.createSocket('udp4');
        await new Promise(resolve => silent.bind(0, '127.0.0.1', resolve));
        silentPort = silent.address().port;
    });

    after(() => {
        camera.close();
        silent.close();
    });

    test('probeIP returns the device', async () => {
        const device = await probeIP('127.0.0.1', cameraPort, 1000);
        assert.equal(device.address, '192.168.0.20');
        assert.equal(device.name, 'Front Door');
    });

    test('probeIP returns null when nothing answers', async () => {
        assert.equal(await probeIP('127.0.0.1', silentPort, 200), null);
    });

    test('multicastProbe collects and de-duplicates responses', async () => {
        const devices = await multicastProbe({
            address: '127.0.0.1',
            port: cameraPort,
            interfaceAddresses: ['127.0.0.1'],
            timeout: 300,
        });
        assert.deepEqual(devices.map(d => d.address), ['192.168.0.20']);
    });

    test('scanSubnet probes each address and de-duplicates devices', async () => {
        const before = probesReceived;
        const progress = [];
        const devices = await scanSubnet({
            subnet: '127.0.0',
            start: 1,
            end: 3,
            port: cameraPort,
            timeout: 500,
            onProgress: p => progress.push(p),
        });
        assert.equal(probesReceived - before, 3);
        assert.equal(devices.length, 1);
        assert.equal(progress.at(-1).percentage, 100);
        assert.equal(progress.at(-1).found, 1);
    });

    test('discoverDevices uses multicast results when there are any', async () => {
        const result = await discoverDevices({
            address: '127.0.0.1',
            port: cameraPort,
            interfaceAddresses: ['127.0.0.1'],
            timeout: 300,
        });
        assert.equal(result.method, 'multicast');
        assert.equal(result.devices.length, 1);
    });

    test('discoverDevices falls back to a subnet scan when multicast finds nothing', async () => {
        const result = await discoverDevices({
            address: '127.0.0.1',
            port: silentPort,
            interfaceAddresses: ['127.0.0.1'],
            ranges: [{ start: '127.0.0.1', end: '127.0.0.1', label: 'loopback' }],
            timeout: 200,
        });
        assert.equal(result.method, 'scan');
        assert.deepEqual(result.devices, []);
    });

    test('discoverDevices in multicast mode does not scan', async () => {
        const result = await discoverDevices({
            mode: 'multicast',
            address: '127.0.0.1',
            port: silentPort,
            interfaceAddresses: ['127.0.0.1'],
            timeout: 200,
        });
        assert.equal(result.method, 'multicast');
        assert.deepEqual(result.devices, []);
    });
});
