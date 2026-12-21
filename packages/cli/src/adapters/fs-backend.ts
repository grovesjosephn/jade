/**
 * Injectable filesystem backend interface.
 * Commands and utils accept a FileSystemBackend and default to the real implementation.
 * Tests can pass a mock backend to simulate filesystem effects without touching disk.
 */
export interface FileSystemBackend {
  pathExists(path: string): Promise<boolean>;
  mkdirp(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  copyFile(source: string, dest: string): Promise<void>;
  writeFile(path: string, contents: string, flag?: "wx"): Promise<void>;
  /** Text contents of a file, or null if it doesn't exist */
  readFile(path: string): Promise<string | null>;
  listDirectories(path: string): Promise<string[]>;
  /** Every entry name in a directory, files and dotfiles included; [] if it doesn't exist */
  listEntries(path: string): Promise<string[]>;
  /** Remove a directory that is empty; throws if anything is in it */
  removeEmptyDir(path: string): Promise<void>;
}

import {
  fsExists,
  fsMkdirp,
  fsRemove,
  fsCopyFile,
  fsWriteFile,
  fsReadFile,
  fsListDirectories,
  fsListEntries,
  fsRemoveEmptyDir,
} from "./fs.ts";

/**
 * Real filesystem backend — delegates to the actual fs utilities.
 * This is the default used by all commands in production.
 */
export const realFileSystemBackend: FileSystemBackend = {
  pathExists: fsExists,
  mkdirp: fsMkdirp,
  remove: fsRemove,
  copyFile: fsCopyFile,
  writeFile: fsWriteFile,
  readFile: fsReadFile,
  listDirectories: fsListDirectories,
  listEntries: fsListEntries,
  removeEmptyDir: fsRemoveEmptyDir,
};
