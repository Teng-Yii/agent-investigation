import { expect, type Page, type Locator } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
/** Capture only visible landmarks; text/coordinates let the book place arrows on this exact frame. */
export async function capture(
  page: Page,
  name: string,
  marks: [Locator, string][],
) {
  const dir = process.env.INVESTIGATION_TUTORIAL_SHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  const view = page.viewportSize()!;
  // Finish any prior smooth scrolling before reading the arrow coordinates.
  await marks[0][0].evaluate((element) =>
    element.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: "instant",
    }),
  );
  const steps = [];
  for (const [locator, text] of marks) {
    const box = await locator.evaluate((element) => {
      const node = element.getBoundingClientRect();
      let x = Math.max(0, node.left),
        y = Math.max(0, node.top),
        right = Math.min(innerWidth, node.right),
        bottom = Math.min(innerHeight, node.bottom);
      for (
        let parent = element.parentElement;
        parent;
        parent = parent.parentElement
      ) {
        const style = getComputedStyle(parent),
          rect = parent.getBoundingClientRect();
        if (/hidden|clip|scroll|auto/.test(style.overflowY)) {
          y = Math.max(y, rect.top);
          bottom = Math.min(bottom, rect.bottom);
        }
        if (/hidden|clip|scroll|auto/.test(style.overflowX)) {
          x = Math.max(x, rect.left);
          right = Math.min(right, rect.right);
        }
      }
      return {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(right - x),
        height: Math.round(bottom - y),
      };
    });
    if (box.width >= 8 && box.height >= 8) steps.push({ text, box });
  }
  expect(steps.length, `visible landmarks for ${name}`).toBeGreaterThan(0);
  await page.screenshot({
    path: join(dir, name + ".png"),
    animations: "disabled",
  });
  await writeFile(
    join(dir, name + ".json"),
    JSON.stringify({ ...view, steps }, null, 2),
  );
}
