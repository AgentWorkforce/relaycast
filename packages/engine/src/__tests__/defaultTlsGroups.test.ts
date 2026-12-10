import net from "node:net";
import tls from "node:tls";
import { describe, expect, it } from "vitest";

/** IANA TLS Supported Groups identifier for X25519MLKEM768 (4588). */
const X25519MLKEM768 = 0x11ec;
/** Classical X25519, which stays in the default list beside the hybrid. */
const X25519 = 0x001d;
/** Classical P-256. */
const SECP256R1 = 0x0017;
const TLS_1_2 = 0x0303;
const SUPPORTED_GROUPS = 10;
const SUPPORTED_VERSIONS = 43;

/**
 * Reads the ClientHello from `tls.connect` with no `ciphers` or `ecdhCurve`,
 * so the assertion is Node's default TLS group list. The Postgres pool sets
 * `minVersion` to TLSv1.2 and CA verification options in `postgresTlsOptions`
 * and does not pass a group list.
 */
describe("default TLS group list", () => {
  it("includes X25519MLKEM768 and still offers classical groups and TLS 1.2", async () => {
    expect(tls.DEFAULT_ECDH_CURVE).toBe("auto");
    expect(tls.DEFAULT_MIN_VERSION).toBe("TLSv1.2");

    const hello = await captureDefaultClientHello();
    const offered = parseClientHello(hello);

    expect(offered.groups).toContain(X25519MLKEM768);
    expect(offered.groups).toContain(X25519);
    expect(offered.groups).toContain(SECP256R1);
    expect(offered.versions).toContain(TLS_1_2);
  });
});

function captureDefaultClientHello(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("expected the probe server to listen on a TCP port"));
        return;
      }

      const hello = new Promise<Buffer>((resolveHello, rejectHello) => {
        const timer = setTimeout(() => {
          rejectHello(new Error("timed out waiting for the default ClientHello"));
        }, 5_000);
        server.once("connection", (socket) => {
          readHandshake(socket).then(
            (message) => {
              clearTimeout(timer);
              socket.destroy();
              resolveHello(message);
            },
            (error: unknown) => {
              clearTimeout(timer);
              socket.destroy();
              rejectHello(error);
            },
          );
        });
      });

      const client = tls.connect({
        host: "127.0.0.1",
        port: address.port,
        servername: "localhost",
      });
      client.on("error", () => {
        // The peer is a raw TCP sink, so the handshake ends after the ClientHello.
      });

      hello.then(
        (message) => {
          client.destroy();
          server.close(() => resolve(message));
        },
        (error: unknown) => {
          client.destroy();
          server.close(() => reject(error));
        },
      );
    });
  });
}

function readHandshake(socket: net.Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      reject(new Error("timed out reading the ClientHello record"));
    }, 5_000);
    const fail = (error: Error) => {
      clearTimeout(timer);
      socket.off("data", onData);
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const message = handshakeMessage(Buffer.concat(chunks));
      if (!message) return;
      clearTimeout(timer);
      socket.off("data", onData);
      resolve(message);
    };
    socket.on("error", fail);
    socket.on("data", onData);
  });
}

/** Concatenate complete TLS handshake records until one handshake message is whole. */
function handshakeMessage(records: Buffer): Buffer | undefined {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset + 5 <= records.length) {
    const length = records.readUInt16BE(offset + 3);
    const end = offset + 5 + length;
    if (end > records.length) break;
    if (records.readUInt8(offset) === 22) {
      parts.push(records.subarray(offset + 5, end));
    }
    offset = end;
    if (parts.length === 0) continue;
    const handshake = Buffer.concat(parts);
    if (handshake.length < 4) continue;
    const messageLength = handshake.readUIntBE(1, 3);
    if (handshake.length >= 4 + messageLength) {
      return handshake.subarray(0, 4 + messageLength);
    }
  }
  return undefined;
}

function parseClientHello(handshake: Buffer): { groups: number[]; versions: number[] } {
  if (handshake.readUInt8(0) !== 1) {
    throw new Error("default handshake is not a ClientHello");
  }
  let offset = 4 + 2 + 32;
  offset += 1 + handshake.readUInt8(offset);
  offset += 2 + handshake.readUInt16BE(offset);
  offset += 1 + handshake.readUInt8(offset);
  if (offset + 2 > handshake.length) {
    throw new Error("default ClientHello has no extensions");
  }
  const extensionsEnd = offset + 2 + handshake.readUInt16BE(offset);
  offset += 2;

  const groups: number[] = [];
  const versions: number[] = [];
  while (offset + 4 <= extensionsEnd) {
    const extensionType = handshake.readUInt16BE(offset);
    const extensionLength = handshake.readUInt16BE(offset + 2);
    offset += 4;
    const data = handshake.subarray(offset, offset + extensionLength);
    offset += extensionLength;
    if (extensionType === SUPPORTED_GROUPS) {
      const listLength = data.readUInt16BE(0);
      for (let index = 2; index + 2 <= 2 + listLength; index += 2) {
        groups.push(data.readUInt16BE(index));
      }
    } else if (extensionType === SUPPORTED_VERSIONS) {
      const listLength = data.readUInt8(0);
      for (let index = 1; index + 2 <= 1 + listLength; index += 2) {
        versions.push(data.readUInt16BE(index));
      }
    }
  }
  if (groups.length === 0) {
    throw new Error("default ClientHello did not advertise supported groups");
  }
  return { groups, versions };
}
