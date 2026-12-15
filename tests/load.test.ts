// Importing the binding builds nothing of Loro.
//
// In a browser Loro's WASM is started by the application, which may do it
// after this module is loaded (on demand, with the editor's own chunk). A
// Loro object built while the module is evaluated throws there: the module
// fails to load and no editor mounts.
import { expect, test, vi } from "vitest";

const built = vi.hoisted(() => [] as string[]);

vi.mock("loro-crdt", async (original) => {
  const loro = await original<typeof import("loro-crdt")>();
  const counted: Record<string, unknown> = { ...loro };
  for (const [name, value] of Object.entries(loro)) {
    if (typeof value === "function" && /^[A-Z]/.test(name)) {
      counted[name] = new Proxy(value, {
        construct(target, args, newTarget) {
          built.push(name);
          return Reflect.construct(target, args, newTarget);
        },
      });
    }
  }
  return counted;
});

test("importing the module builds no Loro object", async () => {
  // The setup file has loaded the module already: load it anew.
  vi.resetModules();
  built.length = 0;
  const binding = await import("../src");
  expect(built).toEqual([]);

  // The count does see one that is built.
  new (await import("loro-crdt")).LoroDoc();
  expect(built).toEqual(["LoroDoc"]);
  expect(binding.LoroSyncPlugin).toBeTypeOf("function");
});
