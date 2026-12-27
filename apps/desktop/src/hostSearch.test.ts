import { describe, expect, it } from "vitest";
import { indexHosts, ranked, parseQuery, directMatch, alternate } from "./hostSearch";
import { emptyHost, type Host } from "./model";

const db: Host = {
  ...emptyHost,
  id: "db",
  label: "База заказов",
  username: "root",
  host: "10.10.1.10",
  port: 2222,
  group: "Core Team",
  tags: "prod, sales",
  keyPath: "/vault/secret-location/private.pem",
  hasSecret: true,
  embeddedKey: true,
};
const edge: Host = {
  ...emptyHost,
  id: "edge",
  label: "Edge Gateway",
  username: "alex",
  host: "10.10.1.1",
  group: "Staging",
  tags: "web,staging",
  favorite: true,
  hasSecret: true,
};
const api: Host = {
  ...emptyHost,
  id: "api",
  label: "API prod",
  host: "api.example.test",
  username: "deploy",
  group: "Core Team",
  tags: "#prod; web",
};
const dev: Host = {
  ...emptyHost,
  id: "dev",
  label: "Development",
  host: "dev.example.test",
  username: "dev",
};
const hosts = [api, dev, edge, db];
const index = indexHosts(hosts);
const search = (text: string, order: string[] = []) =>
  ranked(index, parseQuery(text), order).map((h) => h.id);

describe("Поиск по хранилищу", () => {
  it("находит хост по определённой системе, совмещает фильтры и учитывает исключения", () => {
    const data = indexHosts(hosts, (h) =>
      h === api ? "Ubuntu" : h === edge ? "Windows Server" : h === db ? "Debian" : "",
    );
    const ids = (query: string) => ranked(data, parseQuery(query), []).map((h) => h.id);
    expect(ids('os:"windows server"')).toEqual(["edge"]);
    expect(ids("ос:ubuntu #prod")).toEqual(["api"]);
    expect(ids("debian")).toEqual(["db"]);
    expect(ids("-os:ubuntu #prod")).toEqual(["db"]);
    expect(ids("os:*")).not.toContain("dev");
  });
  it("поднимает избранное и недавние хосты до начала ввода", () => {
    expect(search("", ["dev", "db", "edge"])).toEqual(["edge", "dev", "db", "api"]);
    expect(search("dev", ["db"])[0]).toBe("dev");
  });
  it("находит по аббревиатуре и ошибочной раскладке в обе стороны", () => {
    expect(search("eg")[0]).toBe("edge");
    expect(search("dvlp")[0]).toBe("dev");
    expect(search("зкщв")).toEqual(expect.arrayContaining(["api", "db"]));
    expect(search(",fpf")).toEqual(["db"]);
    expect(alternate("утпдшыр")).toBe("english");
    expect(search('"dvlp"')).toEqual([]);
  });
  it("учитывает несколько фильтров одновременно и вычитает исключения", () => {
    expect(search('group:"Core Team" @root :2222 #prod')).toEqual(["db"]);
    expect(search("#web -группа:staging")).toEqual(["api"]);
    expect(search('тег:sales порт:2222 имя:"База заказов"')).toEqual(["db"]);
    expect(search("ip:10.10 -user:root")).toEqual(["edge"]);
    expect(search("#prod -is:key")).toEqual(["api"]);
    expect(search("is:избранное")).toEqual(["edge"]);
    expect(search("is:password")).toEqual(["edge"]);
  });
  it("выполняет поиск по открытым метаданным и не использует пути к ключам", () => {
    expect(search("secret-location")).toEqual([]);
    expect(search("private.pem")).toEqual([]);
    expect(search("is:key")).toEqual(["db"]);
    expect(search("10.10.1.1")[0]).toBe("edge");
    expect(search("10.1.0.10")).toEqual([]);
  });
  it("обрабатывает похожие хосты и одинаковые имена", () => {
    const same = [{ ...edge, id: "edge-2", username: "root", favorite: false }, edge];
    expect(ranked(indexHosts(same), parseQuery("root@10.10.1.1"))).toEqual([same[0]]);
    expect(ranked(indexHosts(same), parseQuery("ssh alex@10.10.1.1"))).toEqual([edge]);
    expect(search("root@10.10.1.1")).toEqual([]);
    expect(search("alex@10.10.1.1:2222")).toEqual([]);
    expect(directMatch(api, { ...api, username: "Deploy" })).toBe(false);
  });
  it("оставляет доступ к последним элементам большого каталога", () => {
    const docs = indexHosts(
      Array.from({ length: 12000 }, (_, i) => ({
        ...api,
        id: String(i),
        label: "API-" + i,
        host: "api-" + i + ".invalid",
      })),
    );
    expect(ranked(docs, parseQuery("api-11999"))[0]?.id).toBe("11999");
    expect(ranked(docs, parseQuery("group:core"))).toHaveLength(12000);
  });
  it("сопоставляет маски целиком с полем и не принимает их за адрес для входа", () => {
    expect(search("host:*.example.test -name:Dev*")).toEqual(["api"]);
    expect(search("10.10.1.??")).toEqual(["db"]);
    expect(search("@ro* :22??")).toEqual(["db"]);
    expect(search("*@api.*")).toEqual(["api"]);
    expect(parseQuery("root@*").direct).toBeNull();
    expect(search("name:api***prod")).toEqual(["api"]);
    expect(search("name:*zzzz*")).toEqual([]);
  });
  it("не отправляет полный IP на похожий адрес и отличает адреса с ё и е", () => {
    expect(search("10.10.1.1")).toEqual(["edge"]);
    expect(search("10.10.1.")).toEqual(["edge", "db"]);
    expect(directMatch({ ...api, host: "всё.рф" }, { ...api, host: "все.рф" })).toBe(false);
    expect(search("@")).toHaveLength(4);
  });
});

describe("Разбор адресов и команд", () => {
  it.each(["ssh://", "sftp://  ", " SSH ", "sftp  ", "ssh host\nother"])(
    "не подставляет первый хост при неполном адресе %s",
    (text) => {
      expect(parseQuery(text).error).toBeTruthy();
      expect(search(text)).toEqual([]);
    },
  );
  it.each([
    "ssh -p 2222 root@10.10.1.10",
    "ssh://root@10.10.1.10:2222",
    "ssh root@10.10.1.10 -p 2222",
    "root@10.10.1.10:2222",
  ])("открывает сохранённый профиль %s", (text) => {
    expect(search(text)).toEqual(["db"]);
    expect(parseQuery(text).direct).toMatchObject({
      host: db.host,
      username: db.username,
      port: db.port,
    });
  });
  it("понимает IPv6, SFTP и явный выбор протокола", () => {
    expect(parseQuery("sftp -P 23 alice@[2001:db8::11]")).toMatchObject({
      mode: "files",
      direct: { host: "2001:db8::11", port: 23, username: "alice" },
    });
    expect(parseQuery("sftp://dev.example.test")).toMatchObject({ mode: "files", explicit: true });
    expect(parseQuery("ssh edge.invalid", "files").mode).toBe("shell");
    expect(parseQuery("edge.invalid", "files").mode).toBe("files");
    expect(parseQuery("> настройки")).toMatchObject({ commands: true, direct: null });
    expect(search("> API")).toEqual([]);
  });
  it.each([
    "ssh root:invalid@server",
    "ssh root@server;uname",
    "ssh example.test /path",
    "user@host:0",
    "ssh://u@h:65536",
    "ssh -p invalid h",
    "sftp user@server/path",
  ])("не запускает некорректный адрес %s", (s) => {
    const spec = parseQuery(s);
    expect(spec.error).toBeTruthy();
    expect(spec.direct).toBeNull();
    expect(search(s)).toEqual([]);
  });
});
