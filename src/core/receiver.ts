/**
 * Links to an external GNSS / RTK receiver from the browser and streams its NMEA into NmeaReader.
 *
 * - Serial: Web Serial. Covers USB on desktop Chrome/Edge and paired Bluetooth Classic (SPP)
 *   receivers on Chrome for Android and desktop. Emlid Reach sends NMEA this way.
 * - Bluetooth LE: Web Bluetooth with a BLE UART (Nordic UART service, or the HM-10 style FFE0
 *   service used by many ArduSimple / generic BLE bridges).
 *
 * Neither works in Safari on iPhone. There, and in any browser, a receiver that feeds the phone's own
 * location (Android mock location, or an iOS receiver approved for Location Services) shows up as
 * ordinary phone GPS with a small accuracy figure.
 */
import { GnssFix, NmeaReader } from './nmea';

export type Transport = 'serial' | 'ble';

export interface ReceiverLink {
  name: string;
  transport: Transport;
  close(): Promise<void>;
}

const SPP = '00001101-0000-1000-8000-00805f9b34fb';
const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // receiver → phone (notify)
const HM10 = '0000ffe0-0000-1000-8000-00805f9b34fb';
const HM10_CH = '0000ffe1-0000-1000-8000-00805f9b34fb';

/* Minimal typings: Web Serial / Web Bluetooth are not in TypeScript's DOM lib. */
interface SerialPortLike {
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  getInfo?(): { usbVendorId?: number; bluetoothServiceClassId?: string };
}
interface CharLike extends EventTarget { value?: DataView; startNotifications(): Promise<unknown>; stopNotifications(): Promise<unknown> }
interface ServiceLike { getCharacteristic(u: string): Promise<CharLike> }
interface DeviceLike extends EventTarget { name?: string; gatt?: { connect(): Promise<{ getPrimaryService(u: string): Promise<ServiceLike> }>; disconnect(): void; connected: boolean } }
type Nav = Navigator & {
  serial?: { requestPort(o?: { filters?: unknown[]; allowedBluetoothServiceClassIds?: string[] }): Promise<SerialPortLike> };
  bluetooth?: { requestDevice(o: { acceptAllDevices?: boolean; filters?: unknown[]; optionalServices?: string[] }): Promise<DeviceLike> };
};

export function receiverSupport(): { serial: boolean; ble: boolean } {
  const n = (typeof navigator !== 'undefined' ? navigator : {}) as Nav;
  return { serial: !!n.serial, ble: !!n.bluetooth };
}

/** Friendly vendor names for common USB GNSS chips/bridges. */
const USB_VENDORS: Record<number, string> = { 0x1546: 'u-blox', 0x0403: 'FTDI', 0x10c4: 'Silicon Labs', 0x1a86: 'CH340', 0x067b: 'Prolific', 0x2e8a: 'Raspberry Pi', 0x303a: 'Espressif' };

/**
 * Ask the user to pick a receiver and start streaming. Must be called from a click.
 * `onFix` gets every fix, `onEnd` is called once if the link drops (with a reason) or is closed (empty reason).
 */
export async function connectReceiver(
  transport: Transport,
  onFix: (f: GnssFix) => void,
  onEnd: (reason: string) => void,
  baudRate = 115200,
): Promise<ReceiverLink> {
  const reader = new NmeaReader(onFix);
  const dec = new TextDecoder('latin1');
  const n = navigator as Nav;
  let ended = false;
  const end = (r: string) => { if (!ended) { ended = true; onEnd(r); } };

  if (transport === 'serial') {
    if (!n.serial) throw new Error('This browser cannot open serial or Bluetooth Classic ports. Use Chrome or Edge.');
    const port = await n.serial.requestPort({ allowedBluetoothServiceClassIds: [SPP] });
    await port.open({ baudRate });
    const info = port.getInfo?.() ?? {};
    const name = info.bluetoothServiceClassId ? 'Bluetooth receiver' : info.usbVendorId != null ? `${USB_VENDORS[info.usbVendorId] ?? 'USB'} receiver` : 'Serial receiver';
    let rd: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let closing = false;
    (async () => {
      // A non-fatal error (buffer overrun, framing, break) gives the port a fresh `readable`; retry a few times.
      // A finished stream or a fatal error ends the link.
      let why = 'The receiver stopped sending.';
      for (let tries = 0; port.readable && !closing && tries < 5; tries++) {
        rd = port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await rd.read();
            if (done) { tries = Infinity; break; }
            if (value) { reader.push(dec.decode(value, { stream: true })); tries = 0; }
          }
        } catch (e) {
          why = `Receiver link lost: ${(e as Error).message || e}`;
        } finally { rd.releaseLock(); rd = null; }
      }
      end(closing ? '' : why);
    })();
    return {
      name, transport,
      async close() {
        closing = true;
        try { await (rd as ReadableStreamDefaultReader<Uint8Array> | null)?.cancel(); } catch { /* already gone */ }
        try { await port.close(); } catch { /* already closed */ }
        end('');
      },
    };
  }

  if (!n.bluetooth) throw new Error('This browser has no Bluetooth LE access. Use Chrome on Android or desktop.');
  const dev = await n.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [NUS, HM10] });
  const server = await dev.gatt!.connect();
  let ch: CharLike;
  try { ch = await (await server.getPrimaryService(NUS)).getCharacteristic(NUS_TX); }
  catch {
    try { ch = await (await server.getPrimaryService(HM10)).getCharacteristic(HM10_CH); }
    catch { dev.gatt!.disconnect(); throw new Error(`${dev.name || 'This device'} has no Bluetooth LE serial service. If it is an Emlid Reach, connect it with "Bluetooth / USB" instead.`); }
  }
  const onData = () => { const v = ch.value; if (v) reader.push(dec.decode(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), { stream: true })); };
  ch.addEventListener('characteristicvaluechanged', onData);
  await ch.startNotifications();
  let closing = false;
  dev.addEventListener('gattserverdisconnected', () => end(closing ? '' : 'The receiver disconnected.'));
  return {
    name: dev.name || 'BLE receiver', transport,
    async close() {
      closing = true;
      ch.removeEventListener('characteristicvaluechanged', onData);
      try { await ch.stopNotifications(); } catch { /* gone */ }
      try { dev.gatt?.disconnect(); } catch { /* gone */ }
      end('');
    },
  };
}
