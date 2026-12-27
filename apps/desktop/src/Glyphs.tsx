import { tr } from "./i18n";
import { Box, Cloud, Cpu, Database, Globe, HardDrive, Server, SquareTerminal } from "lucide-react";
import type { Host } from "./model";
import { SystemIcon, useSystem } from "./Systems";

export { Folder as GroupGlyph, Server as ServerGlyph } from "lucide-react";

export function Brand() {
  return (
    <svg
      className="brand-mark"
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m5 7 9 9-9 9" strokeWidth="3.5" />
      <path d="M16 25h11" strokeWidth="3.5" />
    </svg>
  );
}

export function TerminalMark() {
  return (
    <img src="/termium.svg" width="72" height="72" draggable={false} alt="" className="terminal-mark" />
  );
}

const badges = [
  [/\bdb\b|database|sql|redis|mongo|база/i, Database, "lilac"],
  [/storage|backup|nas\b|файл|архив/i, HardDrive, "gold"],
  [/web|cdn|nginx|www|сайт/i, Globe, "mint"],
  [/cloud|aws|vps|облако/i, Cloud, "sky"],
  [/raspberry|edge|node|\bpi\b/i, Cpu, "peach"],
  [/docker|container|kube/i, Box, "sky"],
  [/dev|test|staging|тест/i, SquareTerminal, "lilac"],
] as const;
export function HostGlyph({ host }: { host: Host }) {
  const os = useSystem(host);
  if (os)
    return (
      <span className={"badge tone-" + os.tone} title={tr("ОС · {0}", os.name)}>
        <SystemIcon info={os} />
      </span>
    );
  const match = badges.find(([pattern]) => pattern.test(host.label));
  const Icon = match?.[1] ?? Server;
  return (
    <span aria-hidden className={"badge tone-" + (match?.[2] ?? "sky")}>
      <Icon />
    </span>
  );
}
