import { describe, expect, it } from "vitest";
import { cleanHost, emptyHost, endpoint, quickHost, remotePath, sortFiles } from "./model";
import { indexHosts, ranked, parseQuery } from "./hostSearch";

describe("Подключения", () => {
  it.each(["user@host:2222", "root@[2001:db8::1]:2200", "127.0.0.1", "dev-box"])(
    "разбирает %s",
    (address) => {
      expect(endpoint(quickHost(address))).toBe(address);
    },
  );
  it.each([
    "root:pw@server",
    "user@host:0",
    "[::1]:65536",
    "host:bad",
    "ssh user@host",
    "host/path",
    "@server",
    "a@b@c",
  ])("отклоняет %s", (raw) => expect(() => quickHost(raw)).toThrow());
  it("дополняет название и очищает адрес", () => {
    const host = cleanHost({ ...emptyHost, host: " [::1] ", username: " me  ", group: " Разработка " });
    expect(host.label).toBe("::1");
    expect(endpoint(host)).toBe("me@[::1]");
    expect(ranked(indexHosts([host]), parseQuery("разраб"))).toEqual([host]);
  });
});

describe("SFTP", () => {
  it("сохраняет абсолютные и относительные пути", () => {
    expect(remotePath("/var/log", "..")).toBe("/var");
    expect(remotePath("/var", "..")).toBe("/");
    expect(remotePath("/", "..")).toBe("/");
    expect(remotePath("/", "data")).toBe("/data");
    expect(remotePath(".", "архив")).toBe("./архив");
    expect(remotePath("./архив", "..")).toBe(".");
    expect(remotePath(".", "..")).toBe("./..");
    expect(() => remotePath(".", "../x")).toThrow();
  });
  it("сортирует папки перед файлами и учитывает номера", () => {
    const files = ["a10", "a2", "z"].map((name) => ({
      name,
      directory: name === "z",
      size: 0,
      modified: null,
    }));
    expect(sortFiles(files).map((f) => f.name)).toEqual(["z", "a2", "a10"]);
  });
});
