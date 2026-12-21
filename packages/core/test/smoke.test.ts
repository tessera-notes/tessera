import { expect, test } from "vitest";
import * as core from "../src/index";

test("core package loads", () => {
  expect(core).toBeTypeOf("object");
});
