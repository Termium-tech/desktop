import { createContext, useContext } from "react";
import {
  siAlmalinux,
  siAlpinelinux,
  siApple,
  siArchlinux,
  siCentos,
  siDebian,
  siDeepin,
  siFedora,
  siFreebsd,
  siGentoo,
  siKalilinux,
  siLinux,
  siLinuxmint,
  siManjaro,
  siNetbsd,
  siNixos,
  siOpenbsd,
  siOpensuse,
  siPopos,
  siRaspberrypi,
  siRedhat,
  siRockylinux,
  siSlackware,
  siSuse,
  siUbuntu,
  siVoidlinux,
  siZorin,
} from "simple-icons";
import type { Host } from "./model";

type Tone = "peach" | "rose" | "sky" | "mint" | "lilac" | "gold" | "silver";
type SystemInfo = { name: string; path: string; tone: Tone };
function system(name: string, icon: { path: string }, tone: Tone): SystemInfo {
  return { name, path: icon.path, tone };
}
const windows = { path: "M2 2h9.4v9.4H2zm10.6 0H22v9.4h-9.4zM2 12.6h9.4V22H2zm10.6 0H22V22h-9.4z" };
const systems: Record<string, SystemInfo> = {
  ubuntu: system("Ubuntu", siUbuntu, "peach"),
  debian: system("Debian", siDebian, "rose"),
  windows: system("Windows", windows, "sky"),
  "windows-server": system("Windows Server", windows, "sky"),
  "windows-desktop": system("Windows", windows, "sky"),
  fedora: system("Fedora", siFedora, "sky"),
  alpine: system("Alpine Linux", siAlpinelinux, "sky"),
  arch: system("Arch Linux", siArchlinux, "sky"),
  centos: system("CentOS", siCentos, "lilac"),
  rhel: system("Red Hat Enterprise Linux", siRedhat, "rose"),
  rocky: system("Rocky Linux", siRockylinux, "mint"),
  almalinux: system("AlmaLinux", siAlmalinux, "sky"),
  opensuse: system("openSUSE", siOpensuse, "mint"),
  sles: system("SUSE Linux Enterprise Server", siSuse, "mint"),
  gentoo: system("Gentoo", siGentoo, "lilac"),
  nixos: system("NixOS", siNixos, "sky"),
  linux: system("Linux", siLinux, "gold"),
  darwin: system("macOS", siApple, "silver"),
  freebsd: system("FreeBSD", siFreebsd, "rose"),
  openbsd: system("OpenBSD", siOpenbsd, "gold"),
  netbsd: system("NetBSD", siNetbsd, "peach"),
  amzn: system("Amazon Linux", siLinux, "peach"),
  ol: system("Oracle Linux", siLinux, "rose"),
  raspbian: system("Raspberry Pi OS", siRaspberrypi, "rose"),
  manjaro: system("Manjaro", siManjaro, "mint"),
  kali: system("Kali Linux", siKalilinux, "sky"),
  linuxmint: system("Linux Mint", siLinuxmint, "mint"),
  pop: system("Pop!_OS", siPopos, "sky"),
  void: system("Void Linux", siVoidlinux, "mint"),
  slackware: system("Slackware", siSlackware, "silver"),
  deepin: system("Deepin", siDeepin, "sky"),
  zorin: system("Zorin OS", siZorin, "sky"),
};

export const HostSystems = createContext<Record<string, string>>({});
export function systemKey(host: Host) {
  return host.port + "/" + host.host.trim().toLowerCase();
}
export function lookupSystem(known: Record<string, string>, host?: Host | null, override?: string) {
  const key = override ?? (host && known[systemKey(host)]);
  return key && Object.hasOwn(systems, key) ? systems[key] : undefined;
}
export function useSystem(host?: Host | null) {
  return lookupSystem(useContext(HostSystems), host);
}
export function SystemIcon({ info }: { info: SystemInfo }) {
  return (
    <svg
      className={"system-icon tone-" + info.tone}
      role="img"
      aria-label={info.name}
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <title>{info.name}</title>
      <path d={info.path} />
    </svg>
  );
}
