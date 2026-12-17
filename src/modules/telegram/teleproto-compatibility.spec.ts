import bigInt from "big-integer";
import { Api } from "teleproto";
import { IGE } from "teleproto/crypto/IGE";
import { BinaryReader } from "teleproto/extensions/BinaryReader";
import { StringSession } from "teleproto/sessions";

describe("teleproto wire compatibility (no Telegram network access)", () => {
  it.each([false, true])("loads a legacy version-1 session (packed IPv4=%s) and saves it without changing the auth key", async (packed) => {
    // Synthetic version-1 fixtures; never read real instance credentials.
    const key = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
    const address = Buffer.from("149.154.167.51");
    const length = Buffer.alloc(2);
    length.writeUInt16BE(address.length);
    const port = Buffer.from([1, 187]); // 443, network byte order
    const bytes = Buffer.concat([Buffer.from([2]), packed ? Buffer.from([149, 154, 167, 51]) : Buffer.concat([length, address]), port, key]);
    const session = new StringSession(`1${bytes.toString("base64")}`);
    await session.load();
    expect(session.dcId).toBe(2);
    expect(session.serverAddress).toBe("149.154.167.51");
    expect(session.port).toBe(443);
    expect(Buffer.from(session.authKey?.getKey() ?? [])).toEqual(key);
    const restored = new StringSession(session.save());
    await restored.load();
    expect(restored.serverAddress).toBe(session.serverAddress);
    expect(Buffer.from(restored.authKey?.getKey() ?? [])).toEqual(key);
  });

  it("encrypts and decrypts the same AES-256-IGE vector through cifrante", () => {
    const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
    const iv = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 32));
    const plaintext = Buffer.from(Array.from({ length: 64 }, (_, index) => index + 64));
    // Independently calculated with node:crypto AES-256-ECB and IGE chaining.
    const ciphertext = Buffer.from(
      "b6b23cb46d2f43de2c67fc9a3a9e35104fad6ed15177969c1cebc616bcfa482c" +
      "b220e4d159bedfd570df191a805e9d9d13b6d62f0ea1e40541bd31ebe72f51c6", "hex",
    );
    const ige = new IGE(key, iv);
    try {
      expect(Buffer.from(ige.encryptIge(plaintext))).toEqual(ciphertext);
      expect(Buffer.from(ige.decryptIge(ciphertext))).toEqual(plaintext);
    } finally {
      ige.dispose();
    }
  });

  it("preserves large peer IDs and signed access hashes across real TL serialization", () => {
    const peer = new Api.InputPeerChannel({
      channelId: bigInt("9007199254740993"),
      accessHash: bigInt("-9223372036854775808"),
    });
    const decoded = new BinaryReader(peer.getBytes()).tgReadObject() as Api.InputPeerChannel;
    expect(decoded).toBeInstanceOf(Api.InputPeerChannel);
    expect(decoded.channelId.toString()).toBe("9007199254740993");
    expect(decoded.accessHash.toString()).toBe("-9223372036854775808");
  });
});
