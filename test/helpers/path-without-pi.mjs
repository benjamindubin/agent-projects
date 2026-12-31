// A PATH on which only a stand-in for Pi can be found, so that no test runs the Pi of this computer.
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Makes the folder for stand-ins, and puts it first. @param {string} programs */
export function pathWithoutPi(programs) {
  mkdirSync(programs, { recursive: true });
  // Pi can stand beside node, so node comes in by a link of its own.
  symlinkSync(process.execPath, join(programs, "node"));
  const others = (process.env.PATH ?? "").split(delimiter).filter((one) => !existsSync(join(one, "pi")));
  return [programs, ...others].join(delimiter);
}
