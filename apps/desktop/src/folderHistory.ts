export type Direction = "back" | "forward";

// One history per endpoint. Keep only paths, and commit a move only after the
// server (or the local filesystem) successfully resolves and lists the folder.
export class FolderHistory {
  private paths: string[] = [];
  private index = -1;

  target(direction: Direction) {
    return this.paths[this.index + (direction === "back" ? -1 : 1)];
  }

  opened(path: string, direction?: Direction) {
    if (direction) {
      this.index += direction === "back" ? -1 : 1;
      this.paths[this.index] = path;
    } else if (this.paths[this.index] !== path) {
      this.paths.length = this.index + 1;
      this.paths.push(path);
      if (this.paths.length > 100) this.paths.shift();
      this.index = this.paths.length - 1;
    }
  }
}
