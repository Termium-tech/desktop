// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { type Release, releases } from "../../../shared/releases";
import { ReleaseSettings } from "./ReleaseSettings";
import { version } from "../package.json";

vi.mock("../../../shared/releases", async (original) => ({
  ...(await original<typeof import("../../../shared/releases")>()),
  releases: vi.fn(),
}));

afterEach(() => {
  cleanup();
  clearMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const build = (id: string, platform: string): Release => ({
  version: id,
  date: Date.UTC(2026, 1, 1),
  url: "https://github.com/Termium-tech/desktop/releases",
  files: { [platform]: { name: platform, size: 9216, url: "https://invalid.example/download" } },
});

it.each([
  ["Win32", "x86_64", "windows-x64-setup.exe"],
  ["MacIntel", "x86_64", "macos-x64.dmg"],
  ["MacIntel", "aarch64", "macos-arm64.dmg"],
])("only offers matching installers for %s / %s on request", async (platform, arch, suffix) => {
  const user = userEvent.setup();
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  vi.stubGlobal("__TERMIUM_ARCH__", arch);
  const versions: unknown[] = [];
  mockIPC((cmd, args) => {
    expect(cmd).toBe("open_release");
    versions.push(args);
  });
  const other = suffix.startsWith("macos") ? "windows-x64-setup.exe" : "macos-arm64.dmg";
  vi.mocked(releases).mockResolvedValue([
    build("99.2.0", other),
    build("98.0.0", suffix),
    build("0.1.0", suffix),
  ]);
  render(<ReleaseSettings />);
  expect(releases).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Проверить обновления" }));
  expect(await screen.findByText("Доступна новая версия")).toBeTruthy();
  const select = screen.getByRole("combobox") as HTMLSelectElement;
  expect(Array.from(select.options, (o) => o.value)).toEqual(["98.0.0", "0.1.0"]);
  await user.selectOptions(select, "0.1.0");
  await user.click(screen.getByRole("button", { name: "Скачать" }));
  await user.click(screen.getByRole("button", { name: "GitHub Releases" }));
  await waitFor(() => expect(versions).toEqual([{ version: "0.1.0" }, { version: null }]));
});

it("recovers after GitHub is unavailable and compares the installed version", async () => {
  const user = userEvent.setup();
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.stubGlobal("__TERMIUM_ARCH__", "aarch64");
  vi.mocked(releases)
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce([build(version, "macos-arm64.dmg")]);
  render(<ReleaseSettings />);
  const check = screen.getByRole("button", { name: "Проверить обновления" });
  await user.click(check);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("combobox")).toBeNull();
  await user.click(check);
  expect(await screen.findByText("Установлена последняя версия")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("aborts pending release requests when the panel closes", async () => {
  const user = userEvent.setup();
  vi.mocked(releases).mockImplementation(() => new Promise(() => {}));
  const view = render(<ReleaseSettings />);
  await user.click(screen.getByRole("button", { name: "Проверить обновления" }));
  const [signal] = vi.mocked(releases).mock.calls[0]!;
  expect(signal.aborted).toBe(false);
  view.unmount();
  expect(signal.aborted).toBe(true);
});
