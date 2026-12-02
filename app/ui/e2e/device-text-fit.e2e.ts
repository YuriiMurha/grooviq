import type { Locator, Page, TestInfo } from "@playwright/test";
import { FILTER_BP, FILTER_LP24 } from "../src/devices/synth/waveShapes";
import { contrastRatio } from "../src/theme/contrast";
import { expect, presetValues, project, test } from "./fixture";

const sampleName = "Warehouse room microphone — long percussion take 037 — alternate transient edit.wav";
const samplePath = `/qa/sounds/${sampleName}`;
const beat = project(["Percussion", "Missing", "Bass"]);

// These values exercise formats that can be wider away from the endpoints: note names with an
// accidental and a signed octave, fractional semitones, and the Hz/ms unit changes.
const wideTimes = { attack: 99.9, decay: 99.9, release: 99.9 };
beat.channels[0].sample = samplePath;
beat.channels[0].sampler = {
  root: 10, tune: -23.9, cutoff: 9990, glide: 99.9, ...wideTimes,
  flt_attack: 99.9, flt_decay: 99.9, flt_release: 99.9,
};
beat.channels[1].embedded = false;
beat.channels[1].sampler = { ...beat.channels[0].sampler };
Object.assign(beat.channels[2], {
  kind: "synth", sample: null, preset: "808 Glide",
  synth: {
    ...presetValues("808 Glide"), osc1_shape: 0.5, osc2_shape: 2.5, filter_cutoff: 9990, glide: 99.9,
    amp_attack: 99.9, amp_decay: 99.9, amp_release: 99.9,
    flt_attack: 99.9, flt_decay: 99.9, flt_release: 99.9,
  },
});
test.use({ seed: { project: beat, files: { [samplePath]: { kind: "sample" } } } });

async function openEditor(page: Page, name: string): Promise<Locator> {
  await page.getByRole("button", { name: `Edit the ${name}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  await expect(dialog).toBeVisible();
  const fontLoaded = await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return document.fonts.check('11px "Manrope Variable"') &&
      [...document.fonts].some((face) => face.family.replaceAll('"', "") === "Manrope Variable" && face.status === "loaded");
  });
  expect(fontLoaded, "bundled Manrope is loaded").toBe(true);
  if (page.viewportSize()?.width === 900) {
    expect(await dialog.evaluate((el) => el.getBoundingClientRect().width / el.clientWidth), "minimum window draws the device at design size").toBe(1);
  }
  return dialog;
}

async function inspectTextVisibility(dialog: Locator) {
  return dialog.evaluate((root) => {
    type Rgb = readonly [number, number, number];
    type Rgba = readonly [number, number, number, number];
    type PaintFilter = readonly [name: string, amount: number];

    const tolerance = 1;
    const issues: string[] = [];
    const colours: { selector: string; foreground: Rgb; background: Rgb }[] = [];
    let textCount = 0;
    let pointCount = 0;
    const styles = new Map<Element, CSSStyleDeclaration>();
    const styleOf = (el: Element) => {
      const cached = styles.get(el);
      if (cached) return cached;
      const style = getComputedStyle(el);
      styles.set(el, style);
      return style;
    };
    const clamp = (channel: number) => Math.max(0, Math.min(1, channel));
    const angleUnits = new Map([["deg", Math.PI / 180], ["grad", Math.PI / 200], ["rad", 1], ["turn", 2 * Math.PI]]);
    const parsedFilters = new Map<string, PaintFilter[]>();
    const filtersOf = (value: string): PaintFilter[] => {
      const cached = parsedFilters.get(value);
      if (cached) return cached;
      const filters: PaintFilter[] = [];
      let depth = 0;
      let name = "";
      let start = 0;
      // Consume whole top-level functions so nested arguments and quoted URLs are opaque.
      // Blur, drop-shadow and SVG filter graphs are outside the solid-paint model.
      for (const { 0: token, 1: functionName, index } of value.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\\.|([a-z-]*)\(|\)/gi)) {
        if (functionName !== undefined) {
          if (depth++ === 0) {
            name = functionName;
            start = index + token.length;
          }
          continue;
        }
        if (token !== ")" || --depth !== 0) continue;
        const argument = value.slice(start, index).trim();
        if (!argument) {
          filters.push([name, name === "hue-rotate" ? 0 : 1]);
          continue;
        }
        const numeric = argument.match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(%|[a-z]+)?$/i);
        if (!numeric) continue;
        const [, number, unit] = numeric;
        const amount = Number(number);
        if (name === "hue-rotate") filters.push([name, amount * (angleUnits.get(unit) ?? 1)]);
        else if (!unit || unit === "%") filters.push([name, amount / (unit === "%" ? 100 : 1)]);
      }
      parsedFilters.set(value, filters);
      return filters;
    };
    const opacityOf = (style: CSSStyleDeclaration) => filtersOf(style.filter).reduce(
      (opacity, [name, amount]) => name === "opacity" ? opacity * clamp(amount) : opacity, Number(style.opacity),
    );
    // Filter Effects 1 §13 uses unpremultiplied sRGB channels for these shorthands.
    const applyFilter = (colour: Rgba, [name, amount]: PaintFilter): Rgba => {
      const [red, green, blue, alpha] = colour;
      const mapRgb = (map: (channel: number) => number): Rgba =>
        [clamp(map(red)), clamp(map(green)), clamp(map(blue)), alpha];
      switch (name) {
        case "opacity": return [red, green, blue, alpha * clamp(amount)];
        case "brightness": return mapRgb((channel) => channel * amount);
        case "invert": {
          const mix = clamp(amount);
          return mapRgb((channel) => channel + mix * (1 - 2 * channel));
        }
        case "contrast": return mapRgb((channel) => (channel - 0.5) * amount + 0.5);
        case "grayscale": {
          const grey = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
          return mapRgb((channel) => channel + clamp(amount) * (grey - channel));
        }
        case "sepia": {
          const mix = clamp(amount);
          return [
            clamp(red + mix * (0.393 * red + 0.769 * green + 0.189 * blue - red)),
            clamp(green + mix * (0.349 * red + 0.686 * green + 0.168 * blue - green)),
            clamp(blue + mix * (0.272 * red + 0.534 * green + 0.131 * blue - blue)),
            alpha,
          ];
        }
        case "saturate": {
          const grey = 0.213 * red + 0.715 * green + 0.072 * blue;
          return mapRgb((channel) => grey + amount * (channel - grey));
        }
        case "hue-rotate": {
          const grey = 0.213 * red + 0.715 * green + 0.072 * blue;
          const cosine = Math.cos(amount);
          const sine = Math.sin(amount);
          return [
            clamp(grey + cosine * (red - grey) + sine * (blue - grey)),
            clamp(grey + cosine * (green - grey) + sine * (0.143 * red + 0.140 * green - 0.283 * blue)),
            clamp(grey + cosine * (blue - grey) + sine * (-0.787 * red + 0.715 * green + 0.072 * blue)),
            alpha,
          ];
        }
        default: return colour;
      }
    };
    // Let the browser resolve computed RGB and color(srgb …) from color-mix alike.
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Device text contrast needs a 2D canvas");
    context.globalCompositeOperation = "copy";
    const parsedColours = new Map<string, Rgba>();
    const rgba = (value: string): Rgba => {
      const cached = parsedColours.get(value);
      if (cached) return cached;
      context.fillStyle = "transparent";
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
      const colour = [red / 255, green / 255, blue / 255, alpha / 255] as const;
      parsedColours.set(value, colour);
      return colour;
    };
    const transparent: Rgba = [0, 0, 0, 0];
    const over = (ink: Rgba, backdrop: Rgba): Rgba => {
      if (ink[3] === 0) return backdrop;
      if (ink[3] === 1 || backdrop[3] === 0) return ink;
      const behind = backdrop[3] * (1 - ink[3]);
      const alpha = ink[3] + behind;
      return [
        (ink[0] * ink[3] + backdrop[0] * behind) / alpha,
        (ink[1] * ink[3] + backdrop[1] * behind) / alpha,
        (ink[2] * ink[3] + backdrop[2] * behind) / alpha,
        alpha,
      ];
    };
    const layers = new Map<Element, Rgba>();
    const backgroundLayer = (el: Element): Rgba => {
      const cached = layers.get(el);
      if (cached) return cached;
      const style = styleOf(el);
      const solid = rgba(style.backgroundColor);
      // The chart and waveform wells use a subtle radial gradient over the well colour.
      // Use its base colour for contrast. Background images and gradient stops are unsampled.
      const layer = solid[3] === 0 && el.matches(".dwell") && style.backgroundImage !== "none"
        ? rgba(style.getPropertyValue("--well").trim())
        : solid;
      layers.set(el, layer);
      return layer;
    };
    const backgroundOf = (el: Element | null): Rgba => {
      if (!el) return [1, 1, 1, 1]; // The browser's default white canvas.
      const layer = backgroundLayer(el);
      return layer[3] === 1 ? layer : over(layer, backgroundOf(el.parentElement));
    };
    const outsideEditor = backgroundOf(root.parentElement);
    const paintGroup = (el: Element, source: Rgba): Rgba => {
      const style = styleOf(el);
      const [red, green, blue, alpha] = filtersOf(style.filter).reduce(applyFilter, source);
      return [red, green, blue, alpha * Number(style.opacity)];
    };
    const contrastPaints = (el: Element, ink: Rgba, fill?: Element) => {
      let fillGroup: Element | null = fill ?? null;
      let chart = transparent;
      if (fill) {
        const css = styleOf(fill);
        const [red, green, blue, alpha] = rgba(css.fill);
        chart = [red, green, blue, alpha * Number(css.fillOpacity)];
        // The chart fill paints below the text and joins it at their shared ancestor.
        while (fillGroup && !fillGroup.contains(el)) {
          chart = paintGroup(fillGroup, chart);
          fillGroup = fillGroup.parentElement;
        }
      }
      let foreground = ink;
      let background = transparent;
      // Paint each group twice, with and without the glyph. Only composite the outside
      // backdrop after applying the group's filters and CSS opacity to its own pixels.
      for (let group: Element | null = el; group && root.contains(group); group = group.parentElement) {
        const layer = backgroundLayer(group);
        const behind = group === fillGroup ? over(chart, layer) : layer;
        foreground = paintGroup(group, over(foreground, behind));
        background = paintGroup(group, over(background, behind));
      }
      const rgb = ([red, green, blue]: Rgba): Rgb => [red, green, blue];
      return { foreground: rgb(over(foreground, outsideEditor)), background: rgb(over(background, outsideEditor)) };
    };
    const describe = (el: Element) => {
      const param = el.closest("[data-param]");
      const classes = [...el.classList].map((name) => `.${name}`).join("");
      return `${param ? `[data-param="${param.getAttribute("data-param")}"] ` : ""}${el.localName}${classes}`;
    };
    const pixels = (width: number) => `${width.toFixed(1)}px`;
    const spans = (rect: DOMRect, box: DOMRect) => {
      const edges = [
        ["left", box.left - rect.left], ["right", rect.right - box.right],
        ["top", box.top - rect.top], ["bottom", rect.bottom - box.bottom],
      ] as const;
      const overhang = edges.filter(([, distance]) => distance > tolerance)
        .map(([edge, distance]) => `${pixels(distance)} past ${edge}`).join(", ");
      return `${pixels(rect.width)} text vs ${pixels(box.width)} box${overhang ? `, ${overhang}` : ""}`;
    };

    const samplePoints = [[0.1, 0.5], [0.5, 0.5], [0.9, 0.5], [0.5, 0.25], [0.5, 0.75]];
    // The collapsed File details panel can retain layout boxes in Chromium.
    const inClosedDetails = (el: Element) => el.closest("details:not([open])") && !el.closest("summary");
    const controls = [...root.querySelectorAll(".dctl, button, [role=radio], [role=slider], summary")]
      .filter((el) => !inClosedDetails(el) && styleOf(el).visibility === "visible")
      .map((el) => ({ el, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && box.height > 0);
    const checkVisibility = (el: Element, selector: string, rects: DOMRect[]) => {
      textCount++;
      let opacity = 1;
      for (let bound: Element | null = el; bound && root.contains(bound); bound = bound.parentElement) {
        const css = styleOf(bound);
        opacity *= opacityOf(css);
        const mask = css.maskImage || css.getPropertyValue("-webkit-mask-image");
        if (css.clipPath !== "none") issues.push(`${selector}: clip-path on ${describe(bound)} (${css.clipPath})`);
        if (mask && mask !== "none") issues.push(`${selector}: mask on ${describe(bound)} (${mask})`);
      }
      // A 0.4 floor leaves room for deliberately dimmed off states, which still need 3:1 contrast.
      if (opacity < 0.4) issues.push(`${selector}: effective opacity ${opacity.toFixed(3)} below 0.4`);
      const style = styleOf(el);
      if (style.visibility !== "visible") {
        issues.push(`${selector}: visibility is ${style.visibility}`);
        return;
      }
      const svg = el instanceof SVGTextElement ? el.ownerSVGElement : null;
      const [red, green, blue, alpha] = rgba(svg && style.fill !== "currentcolor" ? style.fill : style.color);
      const ink: Rgba = [red, green, blue, alpha * (svg ? Number(style.fillOpacity) : 1)];
      const chartFills = new Set<Element>();
      let sampledPlainBackground = !svg;
      // Shell overlays (e.g. the QA toast) are outside this editor.
      const inEditor = (candidate: Element) => root.contains(candidate);
      const neighbours = new Set<Element>();
      const occluders = new Set<Element | null>();
      for (const rect of rects) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        for (const { el: control, box } of controls) {
          const width = Math.min(rect.right, box.right) - Math.max(rect.left, box.left);
          const height = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
          if (width > tolerance && height > tolerance && !control.contains(el)) neighbours.add(control);
        }

        // Sample inside the text, away from glyph-box edges and inter-line gaps.
        for (const [across, down] of samplePoints) {
          const x = rect.left + rect.width * across;
          const y = rect.top + rect.height * down;
          const stack = svg ? document.elementsFromPoint(x, y) : null;
          let hit = stack ? stack[0] ?? null : document.elementFromPoint(x, y);
          pointCount++;
          if (hit && !inEditor(hit)) hit = (stack ?? document.elementsFromPoint(x, y)).find(inEditor) ?? null;
          if (!el.contains(hit)) occluders.add(hit);
          if (svg && stack) {
            // A chart fill can be behind only part of a label. Check both sampled surfaces.
            const fill = stack.find((candidate) => candidate.matches(".dw-fill") &&
              candidate.closest("svg") === svg &&
              (el.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_PRECEDING));
            if (fill) chartFills.add(fill);
            else sampledPlainBackground = true;
          }
        }
      }
      if (sampledPlainBackground) colours.push({ selector, ...contrastPaints(el, ink) });
      for (const fill of chartFills) colours.push({ selector, ...contrastPaints(el, ink, fill) });
      for (const control of neighbours) issues.push(`${selector}: overlaps ${describe(control)}`);
      for (const hit of occluders) issues.push(`${selector}: occluded by ${hit ? describe(hit) : "the viewport edge"}`);
    };

    const checkText = (el: Element) => {
      if (el.getClientRects().length === 0 || inClosedDetails(el)) return;
      const text = (el instanceof SVGTextElement ? el.textContent : [...el.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join(" "))
        ?.replace(/\s+/g, " ").trim();
      if (!text) return;
      const selector = `${describe(el)} ${JSON.stringify(text)}`;

      if (el instanceof SVGTextElement && el.ownerSVGElement) {
        // Both rects use viewport coordinates, so SVG transforms and device scale agree.
        const textBox = el.getBoundingClientRect();
        const viewport = el.ownerSVGElement.getBoundingClientRect();
        if (textBox.left < viewport.left - tolerance || textBox.right > viewport.right + tolerance ||
            textBox.top < viewport.top - tolerance || textBox.bottom > viewport.bottom + tolerance) {
          issues.push(`${selector}: outside SVG (${spans(textBox, viewport)})`);
        }
        checkVisibility(el, selector, [textBox]);
        return;
      }
      if (!(el instanceof HTMLElement)) return;
      const style = styleOf(el);

      const rects = [...el.childNodes].flatMap((node) => {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) return [];
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
      });
      if (rects.length === 0) return;

      const overflowsWidth = (rect: DOMRect, box: DOMRect) =>
        rect.left < box.left - tolerance || rect.right > box.right + tolerance;
      const box = el.getBoundingClientRect();
      const scrolls = el.clientWidth > 0 && el.scrollWidth > el.clientWidth + tolerance;
      const ellipsis = style.textOverflow === "ellipsis" && style.overflowX !== "visible" &&
        (scrolls || rects.some((rect) => overflowsWidth(rect, box)));
      if ((scrolls || ellipsis) && !(ellipsis && el.title.replace(/\s+/g, " ").includes(text))) {
        const missingTitle = ellipsis ? "; ellipsis has no full title" : "";
        issues.push(`${selector}: scrollWidth ${el.scrollWidth}px vs clientWidth ${el.clientWidth}px${missingTitle}`);
      }

      // Range includes characters hidden by ellipsis. Restrict neighbour checks to the drawn span.
      const visibleRects = ellipsis ? rects.map((rect) => {
        const left = Math.max(rect.left, box.left);
        return new DOMRect(left, rect.top, Math.min(rect.right, box.right) - left, rect.height);
      }) : rects;
      checkVisibility(el, selector, visibleRects);
      // A nowrap span can grow to fit itself and still spill out of its control or grid cell.
      // Positioned or transformed text can cross its control without affecting layout widths.
      const overflowRects = ellipsis ? [box] : rects;
      const control = el.closest(".dctl");
      for (let bound: Element | null = el; bound && root.contains(bound); bound = bound.parentElement) {
        const css = styleOf(bound);
        const bounds = bound.getBoundingClientRect();
        const clips = (overflow: string) => overflow === "hidden" || overflow === "clip";
        const horizontal = bounds.width > 0 && css.display !== "inline";
        const vertical = bound === control || clips(css.overflowY);
        const overflow = overflowRects.find((rect) => (horizontal && overflowsWidth(rect, bounds)) ||
          (vertical && (rect.top < bounds.top - tolerance || rect.bottom > bounds.bottom + tolerance)));
        if (overflow) {
          const edges = DOMRect.fromRect({
            x: horizontal ? overflow.x : bounds.x,
            y: vertical ? overflow.y : bounds.y,
            width: horizontal ? overflow.width : bounds.width,
            height: vertical ? overflow.height : bounds.height,
          });
          issues.push(`${selector}: outside ${describe(bound)} (${spans(edges, bounds)})`);
          break;
        }
      }
    };

    // Decorative overlays can paint over captions even when pointer events pass through them.
    const hitTestStyle = document.createElement("style");
    hitTestStyle.textContent = "*, *::before, *::after { pointer-events: auto !important; }";
    document.head.append(hitTestStyle);
    try {
      root.querySelectorAll("*").forEach(checkText);
      return { issues, colours, textCount, controlCount: controls.length, pointCount };
    } finally {
      hitTestStyle.remove();
    }
  });
}

async function measure(dialog: Locator, state: string, findings: Set<string>) {
  const { issues, colours, textCount, controlCount, pointCount } = await inspectTextVisibility(dialog);
  expect(textCount, `${state} | text elements measured`).toBeGreaterThan(0);
  expect(controlCount, `${state} | interactive controls measured`).toBeGreaterThan(0);
  expect(pointCount, `${state} | occlusion points sampled`).toBeGreaterThan(0);
  for (const issue of issues) findings.add(`${state} | ${issue}`);
  // A coarse visibility floor. The theme contrast suite checks the full text contrast targets.
  for (const { selector, foreground, background } of colours) {
    const ratio = contrastRatio(foreground, background);
    if (ratio < 3) findings.add(`${state} | ${selector}: text contrast ${ratio.toFixed(2)}:1 below 3:1`);
  }
}

type FitEdit = { kind?: string; channel?: number; param?: string; value?: number };
type FitView = { channels?: { id: number; sampler?: Record<string, number>; synth?: Record<string, number> }[] };
type FitJournal = {
  events: { at: number; entry: unknown }[];
  rendered: Record<string, { target: string; value: string | null }>;
};
type FitWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (cmd: string, args?: { edit?: FitEdit }, options?: unknown) => Promise<unknown> };
  __grooviqMock: { view: () => FitView };
  __fitJournal?: FitJournal;
};

const fitFields: readonly string[] = ["sustain", "vel_amp", "filter_keytrack"];

async function reportFitJournal(app: Page, info: TestInfo) {
  try {
    const evidence = await app.evaluate((fields) => {
      const injected = window as unknown as FitWindow;
      if (!injected.__fitJournal) return undefined;
      const stored = injected.__grooviqMock?.view().channels?.map(({ id, sampler, synth }) => ({
        id,
        values: Object.fromEntries(fields.map((param) => [
          param, (param === "filter_keytrack" ? synth : sampler)?.[param],
        ])),
      }));
      return { ...injected.__fitJournal, stored };
    }, fitFields);
    if (!evidence) return;
    const body = JSON.stringify(evidence);
    console.log("DEVICE_EXTREMA " + body);
    await info.attach("device-extrema", { body, contentType: "application/json" });
  } catch {
    // A closed page or unavailable attachment must leave the assertion failure intact.
  }
}

async function measureExtremes(dialog: Locator, state: string, findings: Set<string>, observe = false) {
  await measure(dialog, state, findings);
  // All segmented labels are already present. Batch independent controls' key events to avoid
  // one Playwright round trip per knob. The DOM values confirm that the handlers took effect.
  const knobs = dialog.getByRole("slider").and(dialog.locator(".dctl"));
  expect(await knobs.count()).toBeGreaterThan(0);
  for (const key of ["Home", "End"]) {
    const target = key === "Home" ? "aria-valuemin" : "aria-valuemax";
    await knobs.evaluateAll((elements, { key, observe, fields }) => {
      const injected = window as unknown as FitWindow;
      if (observe && !injected.__fitJournal && injected.__TAURI_INTERNALS__) {
        const journal: FitJournal = { events: [], rendered: {} };
        injected.__fitJournal = journal;
        const shell = injected.__TAURI_INTERNALS__;
        const invoke = shell.invoke;
        const record = (entry: unknown) => {
          if (journal.events.length < 100) journal.events.push({ at: performance.now(), entry });
        };
        shell.invoke = function (this: unknown, ...args) {
          // Keep the receiver, arguments and exact promise used by the app.
          const result = invoke.apply(this, args);
          try {
            const [cmd, payload] = args;
            const edit = cmd === "project_edit" ? payload?.edit : undefined;
            if (edit?.kind === "setInstrumentParam" && edit.param && fields.includes(edit.param)) {
              const { channel, param, value } = edit;
              record({ kind: "invoke", channel, param, value });
              void result.then((reply) => {
                const entry = (reply as FitView | undefined)?.channels?.find(({ id }) => id === channel);
                const stored = (param === "filter_keytrack" ? entry?.synth : entry?.sampler)?.[param];
                record({ kind: "reply", channel, param, value, stored });
              }, (error) => {
                record({ kind: "refused", channel, param, value, message: String(error).slice(0, 180) });
              }).catch(() => { /* The observer's own rejection must stay detached. */ });
            }
          } catch {
            // Observation must never replace a successful invoke with an exception.
          }
          return result;
        };
      }
      const events = observe ? injected.__fitJournal?.events : undefined;
      for (const element of elements) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        const param = events && element.getAttribute("data-param");
        const watched = param && fields.includes(param);
        const before = watched ? element.getAttribute("aria-valuenow") : null;
        const connectedBefore = watched && element.isConnected;
        element.dispatchEvent(event);
        if (watched && events.length < 100) {
          events.push({
            at: performance.now(),
            entry: { kind: "dispatch", key, param, before, connectedBefore, connectedAfter: element.isConnected, handled: event.defaultPrevented },
          });
        }
      }
    }, { key, observe, fields: fitFields });
    await expect.poll(() => knobs.evaluateAll((elements, { target, observe, fields }) => {
      const rendered = observe ? (window as unknown as FitWindow).__fitJournal?.rendered : undefined;
      return elements.filter((element) => {
        const value = element.getAttribute("aria-valuenow");
        const param = rendered && element.getAttribute("data-param");
        if (param && fields.includes(param)) rendered[param] = { target, value };
        return Math.abs(Number(value) - Number(element.getAttribute(target))) > 0.0001;
      }).map((element) => element.getAttribute("data-param"));
    }, { target, observe, fields: fitFields })).toEqual([]);
    await measure(dialog, state, findings);
  }

  // The region markers constrain each other. Restore each bound before moving the next one.
  const start = dialog.locator('.wmark[data-param="start"]');
  const end = dialog.locator('.wmark[data-param="end"]');
  const loop = dialog.locator('.wmark[data-param="loop_start"]');
  if (await start.count()) {
    for (const [marker, first, second] of [[start, "End", "Home"], [end, "Home", "End"], [loop, "End", "Home"]] as const) {
      await marker.press(first);
      await measure(dialog, state, findings);
      await marker.press(second);
      await measure(dialog, state, findings);
    }
  }
}

test("device text contrast sees filters on ink and on the painted group", async ({ app }) => {
  const dialog = await openEditor(app, "Percussion sampler");
  const field = '.dfield[data-param="root"]';
  const value = `${field} .dk-value`;
  const ratio = async () => {
    const { colours } = await inspectTextVisibility(dialog);
    const measured = colours.filter(({ selector }) => selector.startsWith('[data-param="root"] span.dk-value '));
    expect(measured, "the real root-note value is measured").toHaveLength(1);
    return contrastRatio(measured[0].foreground, measured[0].background);
  };

  for (const { filter, group, ink, backdrop, expectedRatio = 1, legible = false } of [
    { filter: "brightness(0)", group: value, ink: "white", backdrop: "black" },
    { filter: "invert(1)", group: value, ink: "#f4d9c0", backdrop: "#0b263f" },
    { filter: "contrast(0)", group: field, ink: "white", backdrop: "#161616" },
    { filter: "invert(1)", group: field, ink: "#f4d9c0", backdrop: "#0b263f", legible: true },
    { filter: "brightness(200%) invert(1)", group: value, ink: "#aaa", backdrop: "black" },
    { filter: "brightness(200%) brightness(50%)", group: value, ink: "white", backdrop: "#808080" },
    { filter: "grayscale(1)", group: value, ink: "#ff0000", backdrop: "#363636" },
    { filter: "saturate(0)", group: value, ink: "#ff0000", backdrop: "#363636" },
    { filter: "hue-rotate(90deg)", group: value, ink: "#ff0000", backdrop: "black", expectedRatio: 2.49 },
    // At 60° the CSS hue-rotation matrix maps green to sRGB (0, 0.97874, 0.97671) after clamping.
    { filter: "hue-rotate(60deg)", group: value, ink: "#00ff00", backdrop: "black", expectedRatio: 15.99 },
    { filter: "sepia(1)", group: value, ink: "#00ff00", backdrop: "#7c7c7c", expectedRatio: 1.95 },
  ]) {
    const base = await app.addStyleTag({ content: `${field} { background: ${backdrop}; } ${value} { color: ${ink}; }` });
    try {
      const caseName = `${filter} on ${group === field ? "the field" : "the value"}`;
      expect.soft(await ratio(), `before ${caseName}`).toBeGreaterThanOrEqual(3);
      const effect = await app.addStyleTag({ content: `${group} { filter: ${filter}; }` });
      try {
        const filtered = expect.soft(await ratio(), `after ${caseName}`);
        if (legible) filtered.toBeGreaterThanOrEqual(3);
        else filtered.toBeCloseTo(expectedRatio, 1);
      } finally {
        await effect.evaluate((el) => { el.parentNode?.removeChild(el); });
      }
    } finally {
      await base.evaluate((el) => { el.parentNode?.removeChild(el); });
    }
  }
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 900, height: 560 }]) {
  test.describe(`${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test("sampler and synth editor text fits", async ({ app }, info) => {
      try {
        const findings = new Set<string>();
        const loaded = await openEditor(app, "Percussion sampler");
        await expect(loaded.getByRole("img", { name: "Percussion waveform" })).toBeVisible();
        await expect(loaded.locator(".sample-name")).toHaveText(sampleName);
        await loaded.getByText("File details", { exact: true }).click();
        await expect(loaded.locator("dd").first()).toBeVisible();
        await measure(loaded, "sampler / file details", findings);
        await loaded.getByText("File details", { exact: true }).click();
        await measureExtremes(loaded, "sampler / loaded", findings);
        await loaded.getByRole("button", { name: "Close the Percussion sampler" }).click();

        const missing = await openEditor(app, "Missing sampler");
        await expect(missing.getByRole("button", { name: "Relink Missing" })).toBeVisible();
        await measureExtremes(missing, "sampler / missing file", findings, true);
        await missing.getByRole("button", { name: "Close the Missing sampler" }).click();

        const synth = await openEditor(app, "Bass synth");
        const status = synth.locator(".synth-output-status");
        await app.keyboard.down("z");
        try {
          await expect(status).toContainText("1 voice");
          await measureExtremes(synth, "synth / live Output", findings, true);
        } finally {
          await app.keyboard.up("z");
        }
        await expect(status).toContainText("0 voices");
        await measure(synth, "synth / idle Output", findings);

        expect(findings.size, `Device text visibility at ${viewport.width}×${viewport.height}:\n${[...findings].join("\n")}`).toBe(0);
      } finally {
        await reportFitJournal(app, info);
      }
    });

    for (const { mode, type, cutoff } of [
      { mode: "LP 24", type: FILTER_LP24, cutoff: 400 },
      { mode: "BP", type: FILTER_BP, cutoff: 80 },
    ]) {
      const name = `${mode} at ${cutoff} Hz`;
      test.describe(name, () => {
        const filterBeat = structuredClone(beat);
        filterBeat.channels[2].synth = {
          ...filterBeat.channels[2].synth,
          filter_type: type, filter_cutoff: cutoff, filter_res: 0.05, filter_drive: 0, filter_env_amt: -0.6,
        };
        test.use({ seed: { project: filterBeat, files: { [samplePath]: { kind: "sample" } } } });

        test("synth filter text fits", async ({ app }) => {
          const synth = await openEditor(app, "Bass synth");
          await expect(synth.getByRole("radio", { name: mode, exact: true })).toBeChecked();
          for (const [param, value] of Object.entries({
            filter_cutoff: cutoff, filter_drive: 0, filter_env_amt: -0.6, filter_res: 0.05,
          })) {
            await expect(synth.locator(`.dctl[data-param="${param}"]`)).toHaveAttribute("aria-valuenow", String(value));
          }
          const response = synth.getByRole("img", { name: "Filter response" });
          await expect(response.getByText("1k", { exact: true })).toBeVisible();
          const findings = new Set<string>();
          await measure(synth, `synth / ${name}`, findings);
          expect([...findings], `Synth filter text visibility at ${viewport.width}×${viewport.height}`).toEqual([]);
        });
      });
    }
  });
}
