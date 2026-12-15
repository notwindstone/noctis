import { describe, expect, test } from "bun:test";

import { PRESETS } from "../src/presets";
import { isDarkColor, NO_CUSTOMISATION, renderCss, sanitize, surfaceOf } from "../src/tokens";

describe("renderCss", () => {
  test("plain Noctis without customisation adds nothing", () => {
    expect(renderCss(null, NO_CUSTOMISATION)).toBe("");
  });

  test("a preset covers both modes and the artwork-tinted elements", () => {
    const css = renderCss(PRESETS[0], NO_CUSTOMISATION);
    expect(css).toContain(`html[data-theme='dark'] [style*='--md-sys-color-surface']`);
    expect(css).toContain(`--md-sys-color-surface: ${PRESETS[0].dark.surface} !important`);
    expect(css).toContain(`--md-sys-color-surface: ${PRESETS[0].light.surface} !important`);
    expect(css).toContain(
      `html[data-theme='dark'] { background: ${PRESETS[0].dark.surface} !important; }`,
    );
  });

  test("the accent wins over the preset, with readable text on it", () => {
    const css = renderCss(PRESETS[0], { ...NO_CUSTOMISATION, accent: "#ffee00" });
    expect(css).toContain("--md-sys-color-primary: #ffee00 !important");
    expect(css).toContain("--md-sys-color-on-primary: #111111 !important");
  });

  test("a background brings text that contrasts with it", () => {
    const css = renderCss(null, { ...NO_CUSTOMISATION, background: "#fafafa" });
    expect(css).toContain("--md-sys-color-on-surface: #1a1a1a !important");
  });

  test("corners, shadows and font stay out of the colours", () => {
    const css = renderCss(null, {
      ...NO_CUSTOMISATION,
      corners: "square",
      flat: true,
      font: "Inter",
    });
    expect(css).toContain("--md-sys-shape-md: 0px !important");
    expect(css).toContain("--md-sys-elevation-2: none !important");
    expect(css).toContain("font-family: Inter,");
    expect(css).not.toContain("--md-sys-color-");
  });
});

describe("sanitize", () => {
  test("drops what could break out of the stylesheet", () => {
    const clean = sanitize({
      accent: "red;}",
      background: "#123456",
      corners: "constructor",
      flat: "yes",
      font: "x}body{display:none",
    });
    expect(clean).toEqual({ ...NO_CUSTOMISATION, background: "#123456" });
  });

  test("survives garbage", () => {
    expect(sanitize(null)).toEqual(NO_CUSTOMISATION);
  });
});

test("every preset has text that contrasts with its surface in the right mode", () => {
  for (const preset of PRESETS) {
    expect(isDarkColor(preset.dark.surface)).toBe(true);
    expect(isDarkColor(preset.light.surface)).toBe(false);
    expect(isDarkColor(preset.dark.text)).toBe(false);
    expect(isDarkColor(preset.light.text)).toBe(true);
  }
});

test("surfaceOf prefers the custom background", () => {
  expect(surfaceOf(PRESETS[0], { ...NO_CUSTOMISATION, background: "#101010" }, true)).toBe(
    "#101010",
  );
  expect(surfaceOf(PRESETS[0], NO_CUSTOMISATION, false)).toBe(PRESETS[0].light.surface);
  expect(surfaceOf(null, NO_CUSTOMISATION, true)).toBeNull();
});
