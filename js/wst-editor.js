"use strict";

const CaptureDecoder = {
    // In a squashed T34 capture, keep row-20-format columns 31-39 that match another transmission of their page (some may be junk)
    keepSquashedMagazine4: false,

    // * onProgress (optional) is called with the share decoded so far, from 0 to 1
    async loadFile(name, bytes, onProgress) {
        if (name.endsWith(".json")) {
            const data = JSON.parse(new TextDecoder().decode(bytes));

            // If the input file is a session JSON, restore the user's saved work
            // * Also recognized by its contents (pages with transmitted versions), in case it was saved with a different format label or none
            const looksLikeSession = Array.isArray(data.pages) && data.pages.some(page => Array.isArray(page?.versions));
            if (data.format === SESSION_FORMAT || looksLikeSession) return { session: data };
            return data;
        }

        if (name.endsWith(".t42")) {
            return decodeT42(bytes, onProgress);
        }

        // A T34 capture is turned into T42 packets first (t34-decode.js): columns 32-39 from the extension packets, the "row 20"
        // format of magazine 4 (and magazine 1 in 1981), and the last-byte repair of the 1993 capture
        if (name.endsWith(".t34")) {
            if (typeof convertT34ToT42 !== "function") {
                throw new Error("t34-decode.js isn't loaded. Add it to the page next to t42-decoder.js to open T34 files.");
            }
            if (bytes.length % 34 !== 0) console.warn(`teletext editor: ${name} isn't a whole number of 34-byte packets; the leftover bytes are skipped.`);
            const converted = convertT34ToT42(bytes, { keepSquashedMagazine4: CaptureDecoder.keepSquashedMagazine4 });
            const decoded = await decodeT42(converted.t42, onProgress);
            decoded.conversionMessages = converted.messages;
            decoded.conversionStats = converted.stats;
            return decoded;
        }

        throw new Error("Unsupported file type. Choose a T34, T42 or JSON file.")
    }
};

/*
* 40 columns since we're converting T34 to T42
* 25 rows total
* Character width is 12
* Character height is 20
*/
const COLUMN_COUNT = 40
const ROW_COUNT = 25
const CELL_WIDTH = 12
const CELL_HEIGHT = 20;

const VIEWER_FONT_FAMILY = '"Teletext50", monospace';

// Ask the browser to load the font
const VIEWER_FONT = `${CELL_HEIGHT}px ${VIEWER_FONT_FAMILY}`;

// This sets the size and baseline that keeps every glyph inside its cell
const viewerFont = {
    size: CELL_HEIGHT - 4,

    // Pixels fron the top of the cell to the text baseline
    baseline: CELL_HEIGHT - 5,

    css: `${CELL_HEIGHT - 4}px ${VIEWER_FONT_FAMILY}`
};


// Various codes
const SPACE = 0x20;
const FIRST_PRINTABLE_BYTE = 0x20;
const LAST_BYTE = 0x7f;
const PARITY_BYTE = 0x80;
const SEVEN_BIT_MASK = 0x7f;

// Control codes
const ControlCode = {
    ALPHA_BLACK: 0x00,
    ALPHA_RED: 0x01,
    ALPHA_GREEN: 0x02,
    ALPHA_YELLOW: 0x03,
    ALPHA_BLUE: 0x04,
    ALPHA_MAGENTA: 0x05,
    ALPHA_CYAN: 0x06,
    ALPHA_WHITE: 0x07,
    NORMAL_SIZE: 0x0c,
    DOUBLE_HEIGHT: 0x0d,
    MOSAIC_BLACK: 0x10,
    MOSAIC_RED: 0x11,
    MOSAIC_GREEN: 0x12,
    MOSAIC_YELLOW: 0x13,
    MOSAIC_BLUE: 0x14,
    MOSAIC_MAGENTA: 0x15,
    MOSAIC_CYAN: 0x16,
    MOSAIC_WHITE: 0x17,
    CONCEAL: 0x18,
    CONTIGUOUS_MOSAIC: 0x19,
    SEPARATED_MOSAIC: 0x1a,
    BLACK_BACKGROUND: 0x1c,
    NEW_BACKGROUND: 0x1d,
    HOLD_MOSAICS: 0x1e,
    RELEASE_MOSAICS: 0x1f
};

const WHITE = 7;
const BLACK = 0;

// WST color palette (black, red, green, yellow, blue, magenta, cyan, white)
const PALETTE = ["#000", "#f00", "#0f0", "#ff0", "#00f", "#f0f", "#0ff", "#fff"];
const COLOR_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

// Special characters
const ENGLISH_CHARACTER_SUBS = {
    0x23: "£",
    0x5b: "←",
    0x5c: "½",
    0x5d: "→",
    0x5e: "↑",
    0x5f: "#",
    0x60: "—",
    0x7b: "¼",
    0x7c: "‖",
    0x7d: "¾",
    0x7e: "÷",
    0x7f: "■"
};

const HIGHLIGHT_ROW_MISSING_FROM_FINAL = "#20c997";

// Row-number gutter drawn down the left of the two viewers

// ^ The teletext page itself, in canvas pixels
const PAGE_WIDTH = COLUMN_COUNT * CELL_WIDTH;

const ROW_NUMBER_GUTTER_WIDTH = 22;
const ROW_NUMBER_FONT = "11px monospace";
const ROW_NUMBER_COLOR = "#8a8a8a";
const ROW_NUMBER_CURRENT_COLOR = "#ffffff";

const HIGHLIGHT_ROW_DIFFERS_FROM_FINAL = "#ffc107";

const isControlCode = byteValue => byteValue < FIRST_PRINTABLE_BYTE;

// ^ Showing control codes: an empty cell holding a control code shows its hex value in large characters, with no shading (as the Teletext Archive's site does)
// * Text and graphics cells (including ones filled by Hold Graphics) are left as they are
// * Text and graphics colors (00-07, 10-17) aren't shown: they're the color codes that can be inserted under the windows
// * The code is written in the site's font (Open Sans), as tall as the cell allows and narrowed to fit its width, with no smoothing
const CONTROL_CODE_FONT = '600 15px "Open Sans", sans-serif';
const LABEL_INK_THRESHOLD = 110;    // pixels at least this opaque are drawn, the rest are left out (a little under half keeps thin strokes whole)

// & Black or white, whichever reads better on a color
function labelColorFor(shade) {
    const digits = shade.length === 4 ? [...shade.slice(1)].map(digit => digit + digit) : [shade.slice(1, 3), shade.slice(3, 5), shade.slice(5, 7)];
    const [red, green, blue] = digits.map(digit => parseInt(digit, 16));
    return 0.299 * red + 0.587 * green + 0.114 * blue > 140 ? "#000" : "#fff";
}

// ^ Crisp text: text drawn with every pixel either fully ink or fully clear, with no gray edges
// * Used for the labels on control-code cells, and in the editing windows (crispText) for every character and the row numbers
// * Each piece of text is drawn once into a small image at the canvas's pixel size, then copied in pixel for pixel
const CRISP_INK_THRESHOLD = 128;
const crispTextCache = new Map();

// & An image of some text: an area width x height (in page pixels) drawn at pixelWidth x pixelHeight screen pixels, with no smoothing
// * x, y, align and baseline place the text inside the area as fillText would; threshold is how opaque a pixel must be to count as ink
function crispTextImage({ text, font, color, width, height, pixelWidth, pixelHeight, x, y, align = "center", baseline = "alphabetic", maxWidth, threshold = CRISP_INK_THRESHOLD }) {
    const key = [text, font, color, width, height, pixelWidth, pixelHeight, x, y, align, baseline, maxWidth, threshold].join("|");
    if (crispTextCache.has(key)) return crispTextCache.get(key);

    const canvas = document.createElement("canvas");
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const context = canvas.getContext("2d");
    if (!context?.getImageData || canvas.width === 0 || canvas.height === 0) return null;

    context.scale(pixelWidth / width, pixelHeight / height);
    context.font = font;
    context.textAlign = align;
    context.textBaseline = baseline;
    context.fillStyle = color;
    if (maxWidth) context.fillText(text, x, y, maxWidth);
    else context.fillText(text, x, y);

    // Every pixel is either fully ink, in the text's own color, or fully clear
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = image.data;
    const probe = document.createElement("canvas").getContext("2d");
    probe.fillStyle = color;
    const hex = probe.fillStyle;   // the browser's #rrggbb form of the color
    const [red, green, blue] = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
    for (let index = 0; index < pixels.length; index += 4) {
        const isInk = pixels[index + 3] >= threshold;
        pixels[index] = red;
        pixels[index + 1] = green;
        pixels[index + 2] = blue;
        pixels[index + 3] = isInk ? 255 : 0;
    }
    context.putImageData(image, 0, 0);
    crispTextCache.set(key, canvas);
    return canvas;
}

// & Where an area lands on the canvas, rounded to whole screen pixels: { left, top, width, height } in canvas pixels
// * Read from the canvas's transform, so it allows for its scale, the row-number gutter and double height
function snappedArea(context, left, top, width, height) {
    const matrix = currentMatrix(context);
    const x0 = Math.round(matrix.a * left + matrix.e);
    const y0 = Math.round(matrix.d * top + matrix.f);
    const x1 = Math.round(matrix.a * (left + width) + matrix.e);
    const y1 = Math.round(matrix.d * (top + height) + matrix.f);
    return { left: x0, top: y0, width: x1 - x0, height: y1 - y0 };
}

// & The canvas's current scale and offset: kept track of on the editing windows (see snapRectanglesToPixels), as asking the canvas
// & for it on every cell is slow, particularly in Safari and Firefox
const currentMatrix = context => context.trackedMatrix ?? context.getTransform();

// & Draw crisp text into place, made at exactly the number of screen pixels it covers, so it lands pixel for pixel
function drawCrispText(context, left, top, width, height, options) {
    if (!context.trackedMatrix && !context.getTransform) return false;
    const area = snappedArea(context, left, top, width, height);
    if (area.width <= 0 || area.height <= 0) return true;
    const image = crispTextImage({ ...options, width, height, pixelWidth: area.width, pixelHeight: area.height });
    if (!image) return false;
    const { a: scaleX, d: scaleY, e: offsetX, f: offsetY } = currentMatrix(context);
    context.imageSmoothingEnabled = false;
    context.drawImage(image, (area.left - offsetX) / scaleX, (area.top - offsetY) / scaleY, area.width / scaleX, area.height / scaleY);
    return true;
}

// & Make a canvas's rectangles land on whole screen pixels, so a page drawn at a scale like 1.5 has no blended edges between cells
// * Only for the editing windows (crispText); everything else draws as usual
function snapRectanglesToPixels(context) {
    if (context.trackedMatrix) return;   // set up once per canvas

    // Keep track of the transform (only scaling and moving are used here), so it never has to be asked for
    const original = {
        save: context.save.bind(context), restore: context.restore.bind(context), translate: context.translate.bind(context),
        scale: context.scale.bind(context), setTransform: context.setTransform.bind(context)
    };
    const saved = [];
    context.trackedMatrix = { a: 1, d: 1, e: 0, f: 0 };
    context.save = () => { saved.push({ ...context.trackedMatrix }); original.save(); };
    context.restore = () => { if (saved.length) context.trackedMatrix = saved.pop(); original.restore(); };
    context.translate = (x, y) => {
        const matrix = context.trackedMatrix;
        context.trackedMatrix = { ...matrix, e: matrix.e + matrix.a * x, f: matrix.f + matrix.d * y };
        original.translate(x, y);
    };
    context.scale = (x, y) => {
        const matrix = context.trackedMatrix;
        context.trackedMatrix = { ...matrix, a: matrix.a * x, d: matrix.d * y };
        original.scale(x, y);
    };
    context.setTransform = (a, b, c, d, e, f) => {
        context.trackedMatrix = { a, d, e, f };
        original.setTransform(a, b, c, d, e, f);
    };

    const fillRect = context.fillRect.bind(context);
    const strokeRect = context.strokeRect.bind(context);
    // The rounded corners are turned back into page coordinates, so the transform never has to change (this runs for every cell)
    context.fillRect = (left, top, width, height) => {
        const { a: scaleX, d: scaleY, e: offsetX, f: offsetY } = context.trackedMatrix;
        const x0 = Math.round(scaleX * left + offsetX);
        const y0 = Math.round(scaleY * top + offsetY);
        const x1 = Math.round(scaleX * (left + width) + offsetX);
        const y1 = Math.round(scaleY * (top + height) + offsetY);
        fillRect((x0 - offsetX) / scaleX, (y0 - offsetY) / scaleY, (x1 - x0) / scaleX, (y1 - y0) / scaleY);
    };

    // Outlines (cursor, selection, row outlines): the line is a whole number of pixels wide and sits inside the rectangle's pixels
    context.strokeRect = (left, top, width, height) => {
        const scale = context.trackedMatrix.a;
        const lineWidth = Math.max(1, Math.round(context.lineWidth * scale));
        const outer = snappedArea(context, left - context.lineWidth / 2, top - context.lineWidth / 2, width + context.lineWidth, height + context.lineWidth);
        const dashes = context.getLineDash().map(length => Math.max(1, Math.round(length * scale)));
        context.save();
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.lineWidth = lineWidth;
        context.setLineDash(dashes);
        strokeRect(outer.left + lineWidth / 2, outer.top + lineWidth / 2, outer.width - lineWidth, outer.height - lineWidth);
        context.restore();
    };
}

// & How many screen pixels the canvas shows per page pixel (its displayed size, allowing for high-resolution screens)
// * A canvas that the page's CSS doesn't size is given its usual size first, so drawing it with more pixels doesn't make it bigger
function screenScaleOf(canvas, drawingWidth) {
    if (!canvas.getBoundingClientRect || typeof getComputedStyle !== "function") return 1;
    // The width the resize observer last saw saves measuring the page's layout on every redraw
    if (canvas.displayedWidth === undefined) {
        if (!canvas.style.width && parseFloat(getComputedStyle(canvas).width) === canvas.width) canvas.style.width = `${drawingWidth}px`;
        canvas.displayedWidth = canvas.getBoundingClientRect().width;
    }
    const displayedWidth = canvas.displayedWidth;
    return displayedWidth > 0 ? displayedWidth * (window.devicePixelRatio || 1) / drawingWidth : 1;
}

// & Write a control code's hex value over its empty cell, in black or white, whichever shows up on the cell's background
// * The label is drawn crisp everywhere, as it's only shown while editing
function drawControlCodeCell(context, left, top, byteValue, backgroundColor) {
    drawCrispText(context, left, top, CELL_WIDTH, CELL_HEIGHT, {
        text: byteValue.toString(16).toUpperCase().padStart(2, "0"),
        font: CONTROL_CODE_FONT, color: labelColorFor(PALETTE[backgroundColor]),
        x: CELL_WIDTH / 2, y: CELL_HEIGHT / 2, baseline: "middle", maxWidth: CELL_WIDTH,
        threshold: LABEL_INK_THRESHOLD
    });
}
const isAlphaColorCode = byteValue => byteValue >= ControlCode.ALPHA_BLACK && byteValue <= ControlCode.ALPHA_WHITE;
const isMosaicColorCode = byteValue => byteValue >= ControlCode.MOSAIC_BLACK && byteValue <= ControlCode.MOSAIC_WHITE;

const isMosaicShape = byteValue => byteValue < 0x40 || byteValue >= 0x60;

const characterForByte = byteValue => ENGLISH_CHARACTER_SUBS[byteValue] ?? String.fromCharCode(byteValue);


// & Draws 2x3 block-mosaic character. Each block is 1 bit
function drawMosaicCharacter(context, left, top, byteValue, color, isSeparated) {
    const blockHeights = [6, 7, 7];
    const blockWidth = CELL_WIDTH / 2;
    const separationGap = isSeparated ? 2 : 0;

    /*
    * 0x01: top-left
    * 0x02: top-right
    * 0x04: middle-left
    * 0x08: middle-right
    * 0x10: bottom-left
    * 0x40: bottom-right
    */
    const blockBits = [0x01, 0x02, 0x04, 0x08, 0x10, 0x40];

    context.fillStyle = color;

    let blockTop = top;
    for (let blockRow = 0; blockRow < 3; blockRow++) {
        for (let blockColumn = 0; blockColumn < 2; blockColumn++) {
            const bit = blockBits[blockRow * 2 + blockColumn];
            if (byteValue & bit) {
                context.fillRect(
                    left + blockColumn * blockWidth + separationGap / 2,
                    blockTop + separationGap / 2,
                    blockWidth - separationGap,
                    blockHeights[blockRow] - separationGap
                );
            }
        }
        blockTop += blockHeights[blockRow];
    }
}


// & Draw the cell
// * backgroundRows: how many rows tall the background is (2 on a double-height row, so the row below takes the colors of the row above)
// * isDoubleHeight: stretch the character itself over two rows
// ^ Set by drawPage while it draws with crispText on (the editing windows): characters are drawn with no smoothing
let isDrawingCrisp = false;

function drawCell(context, left, top, byteValue, foregroundColor, backgroundColor, isMosaic, isSeparated, backgroundRows = 1, isDoubleHeight = false) {
    context.fillStyle = PALETTE[backgroundColor];
    context.fillRect(left, top, CELL_WIDTH, CELL_HEIGHT * backgroundRows);

    if (isControlCode(byteValue)) return;

    // Draw the normal-size character, stretched to twice the height for double height
    context.save();
    context.translate(left, top);
    if (isDoubleHeight) context.scale(1, 2);

    if (isMosaic && isMosaicShape(byteValue)) {
        drawMosaicCharacter(context, 0, 0, byteValue, PALETTE[foregroundColor], isSeparated);
    } else if (!(isDrawingCrisp && drawCrispText(context, 0, 0, CELL_WIDTH, CELL_HEIGHT, {
        text: characterForByte(byteValue), font: viewerFont.css, color: PALETTE[foregroundColor],
        x: CELL_WIDTH / 2, y: viewerFont.baseline
    }))) {
        context.fillStyle = PALETTE[foregroundColor];
        context.fillText(characterForByte(byteValue), CELL_WIDTH / 2, viewerFont.baseline);
    }
    context.restore();
}

// & Whether the row under a Double Height code is free for the bottom half of the text
// * Broadcasters leave that row empty under the double-height text, or send the same text again, since a TV never shows it. They often
// * keep the row's own graphics there, such as the side borders of a boxed table (1983 Keyfax rates: "5 ... j" under each rate), or a
// * clock or page number where the row above is blank. So only the columns where the row above has double-height text count: the row
// * below is free if, in those columns, it's blank or the same, allowing a stray damaged character or two.
// * A row below with its own text under the double-height text means the code is damage (a stray 0D in the middle of a story), so the
// * row is drawn normally and the one below stays visible, unless the row starts with the code (see startsWithDoubleHeight)
const DOUBLE_HEIGHT_CLASH_SHARE = 0.1;   // share of the double-height text's columns where the row below may have other characters
const DOUBLE_HEIGHT_MIN_CLASHES = 1;
function isRowFreeForDoubleHeight(rowBelow, rowBytes) {
    if (!rowBelow) return true;
    const isVisible = byteValue => (byteValue & SEVEN_BIT_MASK) > SPACE;
    if (!rowBelow.some(isVisible)) return true;

    // The columns drawn double height: from Double Height (0D) until Normal Size (0C)
    let isDouble = false;
    let textColumns = 0;
    let clashes = 0;
    for (let column = 0; column < COLUMN_COUNT; column++) {
        const above = rowBytes[column] & SEVEN_BIT_MASK;
        if (above === ControlCode.DOUBLE_HEIGHT) isDouble = true;
        else if (above === ControlCode.NORMAL_SIZE) isDouble = false;
        if (!isDouble || !isVisible(above)) continue;
        textColumns++;
        const below = rowBelow[column] & SEVEN_BIT_MASK;
        if (isVisible(below) && below !== above) clashes++;
    }

    // A row with no double-height text over a row with something on it: the code is most likely damage
    if (textColumns === 0) return false;
    return clashes <= Math.max(DOUBLE_HEIGHT_MIN_CLASHES, textColumns * DOUBLE_HEIGHT_CLASH_SHARE);
}

// & Whether a row starts with Double Height: nothing but control codes and spaces before the 0D (e.g. red, then 0D, then "TELETEXT
// * TRANSMISSION", or the 1987 Infotext pages' two spaces, white, then 0D, to indent the line). That's how pages are laid out, while
// * damage puts a stray 0D among the text. Such a row is drawn double height even when the row below has text of its own, as a TV does
// * (it never shows that row), e.g. the KOIN and WTBS test pages, and Infotext P100, which hides editors' names (JASMIN, EDITOR) under
// * its double-height lines. Column 0 is skipped, as the edge of the line is often damaged
function startsWithDoubleHeight(rowBytes) {
    for (let column = 1; column < COLUMN_COUNT; column++) {
        const byteValue = rowBytes[column] & SEVEN_BIT_MASK;
        if (byteValue === ControlCode.DOUBLE_HEIGHT) return true;
        if (byteValue !== SPACE && !isControlCode(byteValue)) return false;
    }
    return false;
}

// Double height isn't allowed on the header, the last display row, or the row after it
const canUseDoubleHeight = rowNumber => rowNumber > 0 && rowNumber < ROW_COUNT - 2;
const hasDoubleHeight = rowBytes => rowBytes.some(byteValue => (byteValue & SEVEN_BIT_MASK) === ControlCode.DOUBLE_HEIGHT);

// & Measure the viewer font and pick the largest size where the tallest ascender and the deepest descender (g, j, p, q, y) both fit inside one cell, and no glyph is wider than a cell
function fitViewerFontToCell() {
    const context = document.createElement("canvas").getContext("2d");
    if (!context?.measureText) return;

    const MEASURE_SIZE = 100;
    context.font = `${MEASURE_SIZE}px ${VIEWER_FONT_FAMILY}`;
    const sampleCharacters = "HbdfhklAÉ|[]gjpqy£½¾■#@W";

    let ascent = 0;
    let descent = 0;
    let widest = 0;
    for (const character of sampleCharacters) {
        const metrics = context.measureText(character);

        // Measuring is not supported, so keep the starting values
        if (!metrics) return;
        ascent = Math.max(ascent, metrics.actualBoundingBoxAscent || 0);
        descent = Math.max(descent, metrics.actualBoundingBoxDescent || 0);
        widest = Math.max(widest, metrics.width || 0);
    }

    // Again, measuring not supported, keep starting values
    if (!ascent || !widest) return;

    const scaleForHeight = CELL_HEIGHT / (ascent + descent);
    const scaleForWidth = CELL_WIDTH / widest;
    const size = Math.floor(MEASURE_SIZE * Math.min(scaleForHeight, scaleForWidth));

    // Center the glyph box vertically in the cell, then place the baseline under its ascent
    const glyphHeight = (ascent + descent) * size / MEASURE_SIZE;
    const topGap = (CELL_HEIGHT - glyphHeight) / 2;

    viewerFont.size = size;
    viewerFont.baseline = Math.round(topGap + ascent * size / MEASURE_SIZE);
    viewerFont.css = `${size}px ${VIEWER_FONT_FAMILY}`;
}

function prepareCanvasContext(canvas) {
    const context = canvas.getContext("2d");
    context.font = viewerFont.css;
    context.textAlign = "center";
    context.textBaseline = "alphabetic";
    return context;
}

// & Draw one row. With useDoubleHeight, a row containing Double Height (0D) is drawn two rows tall and the function returns true so the caller skips the row below, as a TV does
// * showControlCodes: write each empty control-code cell's code in it (see drawControlCodeCell)
function drawRow(context, rowBytes, top, revealConcealed, useDoubleHeight = false, showControlCodes = false) {
    let foregroundColor = WHITE;
    let backgroundColor = BLACK;
    let isMosaic = false;
    let isSeparated = false;
    let isConcealed = false;

    const isDoubleHeightRow = useDoubleHeight && hasDoubleHeight(rowBytes);
    const backgroundRows = isDoubleHeightRow ? 2 : 1;
    let isDoubleHeight = false;

    // Hold Graphics (1E): while it's on, a control-code cell shows the last block graphic instead of a blank block
    // * Services use it to change color or background mid-shape without a gap
    let isHoldingMosaics = false;
    let heldByte = SPACE;
    let heldSeparated = false;

    for (let column = 0; column < COLUMN_COUNT; column++) {
        const byteValue = rowBytes[column] & SEVEN_BIT_MASK;
        const left = column * CELL_WIDTH;

        if (isControlCode(byteValue)) {
            // Set-at codes take effect in this cell
            if (byteValue === ControlCode.NEW_BACKGROUND) backgroundColor = foregroundColor;
            else if (byteValue === ControlCode.BLACK_BACKGROUND) backgroundColor = BLACK;
            else if (byteValue === ControlCode.HOLD_MOSAICS) isHoldingMosaics = true;
            else if (byteValue === ControlCode.NORMAL_SIZE && isDoubleHeightRow) {
                // Normal Size is set-at. Changing size forgets the held block
                if (isDoubleHeight) heldByte = SPACE;
                isDoubleHeight = false;
            }

            if (isHoldingMosaics && isMosaic) {
                drawCell(context, left, top, heldByte, foregroundColor, backgroundColor, true, heldSeparated, backgroundRows, isDoubleHeight);
            } else {
                drawCell(context, left, top, SPACE, foregroundColor, backgroundColor, false, false, backgroundRows);
                if (showControlCodes && !isAlphaColorCode(byteValue) && !isMosaicColorCode(byteValue)) drawControlCodeCell(context, left, top, byteValue, backgroundColor);
            }

            // Set-after codes take effect from the next cell. Switching between text and graphics forgets the held block
            if (byteValue === ControlCode.DOUBLE_HEIGHT && isDoubleHeightRow) {
                if (!isDoubleHeight) heldByte = SPACE;
                isDoubleHeight = true;
            } else if (isAlphaColorCode(byteValue)) {
                if (isMosaic) heldByte = SPACE;
                foregroundColor = byteValue;
                isMosaic = false;
                isConcealed = false;
            } else if (isMosaicColorCode(byteValue)) {
                if (!isMosaic) heldByte = SPACE;
                foregroundColor = byteValue - ControlCode.MOSAIC_BLACK;
                isMosaic = true;
                isConcealed = false;
            } else if (byteValue === ControlCode.CONCEAL) {
                isConcealed = true;
            } else if (byteValue === ControlCode.CONTIGUOUS_MOSAIC) {
                isSeparated = false;
            } else if (byteValue === ControlCode.SEPARATED_MOSAIC) {
                isSeparated = true;
            } else if (byteValue === ControlCode.RELEASE_MOSAICS) {
                isHoldingMosaics = false;
            }
            continue;
        }

        // Remember the last block graphic for Hold Graphics
        if (isMosaic && isMosaicShape(byteValue)) {
            heldByte = byteValue;
            heldSeparated = isSeparated;
        }

        const byteToDraw = isConcealed && !revealConcealed ? SPACE : byteValue;

        drawCell(context, left, top, byteToDraw, foregroundColor, backgroundColor, isMosaic, isSeparated, backgroundRows, isDoubleHeight);
    }

    return isDoubleHeightRow;
}

// & Numbers 0–24 down the gutter; the current row's number is brighter
function drawRowNumbers(context, currentRow, crisp = false) {
    context.save();
    context.font = ROW_NUMBER_FONT;
    context.textAlign = "right";
    context.textBaseline = "middle";
    for (let rowNumber = 0; rowNumber < ROW_COUNT; rowNumber++) {
        const color = rowNumber === currentRow ? ROW_NUMBER_CURRENT_COLOR : ROW_NUMBER_COLOR;
        const top = rowNumber * CELL_HEIGHT;
        if (crisp && drawCrispText(context, 0, top, ROW_NUMBER_GUTTER_WIDTH, CELL_HEIGHT, {
            text: String(rowNumber), font: ROW_NUMBER_FONT, color,
            x: ROW_NUMBER_GUTTER_WIDTH - 5, y: CELL_HEIGHT / 2, align: "right", baseline: "middle"
        })) continue;
        context.fillStyle = color;
        context.fillText(String(rowNumber), ROW_NUMBER_GUTTER_WIDTH - 5, top + CELL_HEIGHT / 2);
    }
    context.restore();
}

function drawPage(canvas, pageRows, options = {}) {
    const {
        highlightMissingRows = true,
        revealConcealed = false,
        cursor = null,
        rowOutlines = {},
        selection = null,
        pastePreview = null,
        showRowNumbers = false,
        scale = 1,  // 2 draws everything twice the size (e.g. for PNG export)
        doubleHeight = false,  // Draw Double Height text as a TV would; the row below it is hidden. Off while editing so every row stays visible
        misspellings = [],  // Words to underline: { row, startColumn, endColumn }
        changedCells = [],  // Cells edited by hand: { row, column }
        showControlCodes = false,  // Write the code in each empty control-code cell
        crispText = false   // No smoothing on characters, row numbers or underlines (the editing windows). PNG export keeps the usual drawing
    } = options;
    isDrawingCrisp = crispText;

    // The page is shown larger than it's drawn (by the page's CSS, and on high-resolution screens), and the browser smooths it as it
    // scales it up, which blurs every edge again. "pixelated" makes it scale by repeating pixels instead
    // Better still, the editing windows are drawn with as many pixels as they're shown with, so nothing is scaled at all
    // (pixelated only covers a pixel left over from rounding)
    let drawScale = scale;
    if (crispText && canvas.style) {
        canvas.style.imageRendering = "pixelated";
        drawScale = screenScaleOf(canvas, (showRowNumbers ? ROW_NUMBER_GUTTER_WIDTH : 0) + PAGE_WIDTH);
    }
    try {
        drawPageContents(canvas, pageRows, {
            ...options, highlightMissingRows, revealConcealed, cursor, rowOutlines, selection, pastePreview,
            showRowNumbers, scale: drawScale, doubleHeight, misspellings, changedCells, showControlCodes, crispText
        });
    } finally {
        isDrawingCrisp = false;
    }
}

function drawPageContents(canvas, pageRows, options) {
    const { highlightMissingRows, revealConcealed, cursor, rowOutlines, selection, pastePreview, showRowNumbers, scale, doubleHeight,
        misspellings, changedCells, showControlCodes, crispText } = options;

    const gutterWidth = showRowNumbers ? ROW_NUMBER_GUTTER_WIDTH : 0;
    const drawingWidth = gutterWidth + PAGE_WIDTH;
    const drawingHeight = ROW_COUNT * CELL_HEIGHT;
    // Resizing a canvas throws away its pixels and settings, which is slow at screen size, so the editing windows only resize when
    // their size changes; otherwise their settings are put back to the start (the whole page is painted over below)
    const pixelWidth = Math.round(drawingWidth * scale);
    const pixelHeight = Math.round(drawingHeight * scale);
    const keepsSize = crispText && canvas.width === pixelWidth && canvas.height === pixelHeight;
    if (!keepsSize) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
    }

    // The size of the page drawn, so a pointer position can be turned into a cell whatever the scale
    canvas.pageWidth = drawingWidth;
    canvas.pageHeight = drawingHeight;
    const context = prepareCanvasContext(canvas);
    if (crispText) snapRectanglesToPixels(context);
    if (keepsSize) {
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.globalAlpha = 1;
        context.lineWidth = 1;
        context.setLineDash([]);
        context.imageSmoothingEnabled = true;
    }

    // Everything below is drawn at the page size and is sharply scaled up
    context.scale(canvas.width / drawingWidth, canvas.height / drawingHeight);
    context.fillStyle = "#000";
    context.fillRect(0, 0, drawingWidth, drawingHeight);

    if (showRowNumbers) {
        drawRowNumbers(context, cursor?.row ?? selection?.endRow ?? null, crispText);

        // Everything below is drawn in page coordinates
        context.translate(gutterWidth, 0);
    }

    for (let rowNumber = 0; rowNumber < ROW_COUNT; rowNumber++) {
        const rowBytes = pageRows[rowNumber];
        const top = rowNumber * CELL_HEIGHT

        if (!rowBytes) {
            if (highlightMissingRows) {
                context.fillStyle = "rgba(220, 53, 69, .35)";
                context.fillRect(0, top, PAGE_WIDTH, CELL_HEIGHT);
            }
            continue;
        }

        const drewTwoRows = drawRow(context, rowBytes, top, revealConcealed,
            doubleHeight && canUseDoubleHeight(rowNumber)
            && (startsWithDoubleHeight(rowBytes) || isRowFreeForDoubleHeight(pageRows[rowNumber + 1], rowBytes)),
            showControlCodes);

        if (rowOutlines[rowNumber]) {
            context.strokeStyle = rowOutlines[rowNumber];
            context.lineWidth = 2;
            context.strokeRect(1, top + 1, PAGE_WIDTH - 2, CELL_HEIGHT - 2);
        }

        // The row below a double-height row is covered by its bottom half
        if (drewTwoRows) rowNumber++;
    }

    // Edited characters are tinted, under the selection and cursor
    if (changedCells.length > 0) {
        context.fillStyle = CHANGED_CELL_COLOR;
        changedCells.forEach(({ row, column }) => context.fillRect(column * CELL_WIDTH, row * CELL_HEIGHT, CELL_WIDTH, CELL_HEIGHT));
    }

    if (selection) {
        const bounds = getSelectionBounds(selection);
        const left = bounds.left * CELL_WIDTH;
        const top = bounds.top * CELL_HEIGHT;
        const width = (bounds.right - bounds.left + 1) * CELL_WIDTH;
        const height = (bounds.bottom - bounds.top + 1) * CELL_HEIGHT;
        context.fillStyle = "rgba(13, 110, 253, .35)";
        context.fillRect(left, top, width, height);
        context.strokeStyle = "#6ea8fe";
        context.lineWidth = 2;
        context.strokeRect(left + 1, top + 1, width - 2, height - 2);
    }

    if (pastePreview) {
        const visibleWidth = Math.min(pastePreview.width, COLUMN_COUNT - pastePreview.column);
        const visibleHeight = Math.min(pastePreview.height, ROW_COUNT - pastePreview.row);
        context.save();
        context.setLineDash([4, 3]);
        context.strokeStyle = HIGHLIGHT_ROW_MISSING_FROM_FINAL;
        context.lineWidth = 2;
        context.strokeRect(pastePreview.column * CELL_WIDTH + 1, pastePreview.row * CELL_HEIGHT + 1, visibleWidth * CELL_WIDTH - 2, visibleHeight * CELL_HEIGHT - 2);
        context.restore();
    }

    misspellings.forEach(word => drawSpellingUnderline(context, word, crispText));

    if (cursor) {
        context.strokeStyle = CURSOR_COLOR;
        context.lineWidth = 2;
        context.strokeRect(cursor.column * CELL_WIDTH + 1, cursor.row * CELL_HEIGHT + 1, CELL_WIDTH - 2, CELL_HEIGHT - 2);
    }
}

// ^ Colors for the final page while editing
const CURSOR_COLOR = "#ff00ff";                      // Magenta outline
const CHANGED_CELL_COLOR = "rgba(255, 160, 0, .45)";   // Orange tint over each edited character

// & Cells of the final page that differ from what the entry started with: changed characters, and every cell of a row that was
// & added where none was received. A row that was cleared shows as missing instead
function changedCellsOf(finalRows, startingRows) {
    const cells = [];
    for (let row = 0; row < ROW_COUNT; row++) {
        const finalRow = finalRows[row];
        if (!finalRow) continue;
        const startingRow = startingRows[row];
        for (let column = 0; column < COLUMN_COUNT; column++) {
            if (!startingRow || (finalRow[column] & SEVEN_BIT_MASK) !== (startingRow[column] & SEVEN_BIT_MASK)) cells.push({ row, column });
        }
    }
    return cells;
}

// & Red wavy line along the bottom of a misspelled word
const SPELLING_UNDERLINE_COLOR = "#ff4d4f";
function drawSpellingUnderline(context, { row, startColumn, endColumn }, crisp = false) {
    const left = startColumn * CELL_WIDTH;
    const right = (endColumn + 1) * CELL_WIDTH;
    const baseline = (row + 1) * CELL_HEIGHT - 2;
    context.save();

    // Crisp: the same zigzag made of whole-pixel steps, 2 pixels up then 2 down
    if (crisp) {
        context.fillStyle = SPELLING_UNDERLINE_COLOR;
        for (let x = left, up = true; x < right; x += 2, up = !up) context.fillRect(x, baseline - (up ? 2 : 1), Math.min(2, right - x), 1);
        context.restore();
        return;
    }

    context.strokeStyle = SPELLING_UNDERLINE_COLOR;
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(left, baseline);
    for (let x = left, up = true; x < right; x += 2, up = !up) context.lineTo(Math.min(x + 2, right), baseline + (up ? -1.5 : 0));
    context.stroke();
    context.restore();
}

const rowToPlainText = rowBytes => rowBytes.map(byteValue => {
    const sevenBitValue = byteValue & SEVEN_BIT_MASK;
    return isControlCode(sevenBitValue) ? " " : characterForByte(sevenBitValue);
}).join("");


function pageToScreenReaderText(pageRows) {
    return pageRows.map((rowBytes, rowNumber) =>
        rowBytes ? `Row ${rowNumber}: ${rowToPlainText(rowBytes).trimEnd()}` : `Row ${rowNumber}: not received`).join("\n");
}


// ! Spell check
// * Misspelled words on the final page get a red wavy underline. Only the final page is checked, and the underline is never exported
// * Uses Hunspell's US English dictionary (the same one as LibreOffice and Firefox) through nspell, loaded the first time it's needed
const SPELLING_LIBRARY_URL = "https://cdn.jsdelivr.net/npm/nspell@2.1.5/+esm";
const SPELLING_DICTIONARY_URL = "https://cdn.jsdelivr.net/npm/dictionary-en@4.0.0/";

// Words the dictionary doesn't know that turn up on US teletext pages. Add more here (case doesn't matter)
const SPELLING_ALLOWED_WORDS = [
    "Keyfax", "teletext", "Electra", "DaTaVizion",
    "winless", "hander", "handers", "rebounder", "rebounders", "baserunner", "lineman", "midseason", "preseason", "nightcap", "postgame", "pregame"
];

// Leave short all-capital words alone, since most are abbreviations (NBC, USA, AM)
const SPELLING_SKIP_CAPITALS_UP_TO = 4;

// ^ Capitalized words are mostly names (Gabe, Steelers, Costa Rica, El Salvador, Notre Dame), which no dictionary can keep up with, so they're skipped
// * Set to true to check them too
const SPELLING_CHECK_CAPITALIZED = false;    // Words like "Rica" and "Oilers"
const SPELLING_CHECK_ALL_CAPITALS = false;   // Words like "PENDLETON" and "HANCOCK"; headlines are often all capitals, but so are names in them

const spelling = {
    checker: null,       // nspell instance once loaded
    loading: null,       // promise while the dictionary downloads
    failed: false,
    results: new Map()   // word = true if spelled correctly
};

// & Download the dictionary the first time spell check is used, then redraw the page
function loadSpellChecker() {
    if (spelling.checker || spelling.loading || spelling.failed) return;
    announceStatus("Loading the spelling dictionary…");
    spelling.loading = Promise.all([
        import(SPELLING_LIBRARY_URL),
        fetch(SPELLING_DICTIONARY_URL + "index.aff").then(response => response.text()),
        fetch(SPELLING_DICTIONARY_URL + "index.dic").then(response => response.text())
    ]).then(([library, aff, dic]) => {
        const nspell = library.default ?? library;
        spelling.checker = nspell(aff, dic);
        SPELLING_ALLOWED_WORDS.forEach(word => spelling.checker.add(word));
        spelling.results.clear();
        announceStatus("Spell check is on. Misspelled words on the final page are underlined in red.");
        if (editorState.selectedPageIndex >= 0) renderPageViews();
    }).catch(error => {
        spelling.failed = true;
        announceStatus(`Couldn't load the spelling dictionary (${error.message}). Spell check is off.`);
    }).finally(() => { spelling.loading = null; });
}

const isSpellCheckOn = () => elements.spellingOption ? elements.spellingOption.checked : true;

function isSpelledCorrectly(word) {
    if (!spelling.results.has(word)) {
        const lower = word.toLowerCase();
        spelling.results.set(word, spelling.checker.correct(word) || spelling.checker.correct(lower)
            || SPELLING_ALLOWED_WORDS.some(allowed => allowed.toLowerCase() === lower));
    }
    return spelling.results.get(word);
}

// & Which columns of a row show text, as on screen: block graphics, control codes and concealed text aren't words
function textCellsOfRow(rowBytes) {
    let isMosaic = false;
    let isConcealed = false;
    return rowBytes.map(rawByte => {
        const byteValue = rawByte & SEVEN_BIT_MASK;
        if (isControlCode(byteValue)) {
            if (isAlphaColorCode(byteValue)) { isMosaic = false; isConcealed = false; }
            else if (isMosaicColorCode(byteValue)) { isMosaic = true; isConcealed = false; }
            else if (byteValue === ControlCode.CONCEAL) isConcealed = true;
            return null;
        }
        if (isConcealed || (isMosaic && isMosaicShape(byteValue))) return null;
        return characterForByte(byteValue);
    });
}

const isLetter = character => /[A-Za-z]/.test(character ?? "");

// & Whether a word is one to check at all
function shouldCheckWord(word, cells, startColumn, endColumn) {
    if (word.length < 2) return false;

    // Joined to a number (10th, 4PM)
    if (/\d/.test(cells[startColumn - 1] ?? "") || /\d/.test(cells[endColumn + 1] ?? "")) return false;

    // Abbreviations, including plurals such as GIs and RBIs
    const stem = word.endsWith("s") ? word.slice(0, -1) : word;
    const isAllCapitals = word === word.toUpperCase();
    if (stem === stem.toUpperCase() && stem.length <= SPELLING_SKIP_CAPITALS_UP_TO) return false;
    if (isAllCapitals) return SPELLING_CHECK_ALL_CAPITALS;

    // Names and other capitalized words
    if (word[0] === word[0].toUpperCase()) return SPELLING_CHECK_CAPITALIZED;
    return true;
}

// & Part of a hyphenated word (left-hander, pre-game, twi-night) that's fine as part of the whole
function isKnownCompoundPart(cells, startColumn, endColumn) {
    const joinedBefore = cells[startColumn - 1] === "-" && isLetter(cells[startColumn - 2]);
    const joinedAfter = cells[endColumn + 1] === "-" && isLetter(cells[endColumn + 2]);
    if (!joinedBefore && !joinedAfter) return false;

    // Short pieces such as "pre", "co" and "twi" are fine
    if (endColumn - startColumn + 1 <= 3) return true;

    // The whole thing is a word without the hyphen (double-header = doubleheader)
    let left = startColumn;
    while (left > 0 && (isLetter(cells[left - 1]) || (cells[left - 1] === "-" && isLetter(cells[left - 2])))) left--;
    let right = endColumn;
    while (right < COLUMN_COUNT - 1 && (isLetter(cells[right + 1]) || (cells[right + 1] === "-" && isLetter(cells[right + 2])))) right++;
    const whole = cells.slice(left, right + 1).join("");
    return isSpelledCorrectly(whole) || isSpelledCorrectly(whole.replaceAll("-", ""));
}

// & Find the misspelled words on a page. Row 0 (the header) is skipped
function findMisspellings(pageRows) {
    if (!spelling.checker) return [];
    const found = [];
    for (let row = 1; row < ROW_COUNT; row++) {
        const rowBytes = pageRows[row];
        if (!rowBytes) continue;
        const cells = textCellsOfRow(rowBytes);

        // A word is letters with apostrophes inside it (night's), split by anything else (spaces, hyphens, slashes, control codes)
        let column = 0;
        while (column < COLUMN_COUNT) {
            if (!/[A-Za-z]/.test(cells[column] ?? "")) { column++; continue; }
            const startColumn = column;
            while (column < COLUMN_COUNT && /[A-Za-z']/.test(cells[column] ?? "")) column++;
            let endColumn = column - 1;
            while (cells[endColumn] === "'") endColumn--;
            const word = cells.slice(startColumn, endColumn + 1).join("");

            if (shouldCheckWord(word, cells, startColumn, endColumn) && !isSpelledCorrectly(word) && !isKnownCompoundPart(cells, startColumn, endColumn)) {
                found.push({ row, startColumn, endColumn });
            }
        }
    }
    return found;
}

// & The underlines to draw on the final page right now
function finalPageMisspellings() {
    if (!isSpellCheckOn()) return [];
    if (!spelling.checker) { loadSpellChecker(); return []; }
    return findMisspellings(editorState.finalPageRows);
}

const editorState = {
    decodedPages: [],
    groupedPages: [],                    // * decodedPages with subpages that share a subcode separated by content
    sortedPages: [],                     // * groupedPages before any transmissions were separated by hand
    separatedTransmissions: new Set(),   // * receivedAt of each transmission made its own subpage by hand
    unattributed: [],                    // * copies whose header was damaged or missed that joined a page sent under many numbers (saved with a session)
    pages: [],
    selectedPageIndex: -1,
    comparedVersionIndex: 0,
    finalPageRows: [],
    cursor: { column: 0, row: 0 },
    selection: null,
    finalSelection: null,                // * Characters selected on the final page to copy to another page
    lastSelected: "compared",            // * Which view the latest selection was made in, "compared" or "final"
    clipboard: null,
    showPastePreview: false,             // * Dashed outline of where a paste would land, which is shown after copying and hidden after pasting
    undoHistory: [],
    removedPageKeys: new Set(),
    removalSteps: [],                    // * Each removal's keys, newest last, so they can be restored one step at a time. Also logs entries removed from the list (pages to not be exported)
    checkedPageKeys: new Set(),          // * Entries ticked in the page list for "Remove checked"
    lastCheckedIndex: null,              // * For shift-click range selection
    subpageOrder: new Map(),             // * Page number: entry keys of its subpages in the order set by hand (see moveSubpageTo)
    sportScreenSchemes: new Map(),       // * Entry key: { scheme, wholeFooter } of a subscription page that was unscrambled, to scramble it again the same way
    startingRows: [],                    // * The selected entry's final page before any editing, to highlight what's been changed
    editedPageRows: new Map(),           // * Entry key: its final final page that's kept when switching pages
    sourceFileName: "",
    hasUnsavedChanges: false,            // * Set by any change, cleared by "Save Work" or opening a file
    importSource: null,                  // * Session or JSON export to import pages from: { fileName, entries: [{ number, subcode, subpage, transmission, rows, edited }] }
    importedPages: new Map(),            // * Entry key: where its imported page came from (saved with the session and listed in the JSON export)
    rowsFromOtherSamples: new Map()      // * Entry key: Map of row number to the sample and page its pasted characters came from
};

// Limit undo steps to 200
const MAX_UNDO_STEPS = 200;

const getElement = id => document.getElementById(id);

// ^ The page list can hold thousands of entries (about 9,700 on 1993-01-31). Containing it keeps a change elsewhere on the page (a
// ^ typed character) from making the browser lay out the whole list again. (Skipping entries out of view with content-visibility
// ^ was tried too, and cost more than it saved)
(() => {
    const style = document.createElement("style");
    style.textContent = `
        #pageList { contain: content; }
        #versionStrip { contain: content; }`;
    document.head?.append(style);
})();

// & The line under the windows that says what the control code under the pointer (or the cursor) does
// * Added after the clipboard line, with the same look, when the page doesn't have one of its own (<p id="codeInfo"></p>)
function addControlCodeInfo() {
    const line = document.createElement("p");
    line.id = "codeInfo";
    const clipboardLine = getElement("clipInfo");
    if (clipboardLine) {
        line.className = clipboardLine.className;
        clipboardLine.after(line);
    } else {
        document.body.append(line);
    }
    return line;
}

// & The "Subpage" box for putting subpages in order by hand, added after the Subcode box when the page doesn't have one of its own
// * To place it yourself: <input type="number" id="subpagePlace" min="1"> (a button with id="subpageOrderReset" puts the order back)
function addSubpagePlaceControl() {
    const input = document.createElement("input");
    input.type = "number";
    input.id = "subpagePlace";
    input.min = "1";
    input.className = "form-control form-control-sm";
    input.style.maxWidth = "5em";
    input.setAttribute("aria-label", "Subpage place: change it to move this subpage");
    const reset = document.createElement("button");
    reset.type = "button";
    reset.id = "subpageOrderReset";
    reset.className = "btn btn-sm btn-outline-secondary";
    reset.textContent = "Reset order";
    const label = document.createElement("label");
    label.className = "d-flex align-items-center gap-2";
    label.append("Subpage", input, reset);
    const subcode = getElement("subcode");
    const after = subcode?.closest("label, .mb-2, .mb-3, .col, div") ?? subcode;
    if (after) after.after(label);
    else document.body.append(label);
    return input;
}

// & The "Show control codes" checkbox, added next to "Reveal concealed" when the page doesn't have one of its own
// * To place it yourself, add <label><input type="checkbox" id="optControlCodes"> Show control codes</label> to the HTML
function addControlCodesOption() {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = "optControlCodes";
    const label = document.createElement("label");
    label.append(checkbox, " Show control codes");
    const reveal = getElement("optReveal");
    const revealLabel = reveal?.closest("label") ?? reveal?.parentElement;
    if (revealLabel) revealLabel.after(" ", label);
    return checkbox;
}

// Page elements
const elements = {
    statusBar: getElement("status"),
    fileInput: getElement("fileInput"),
    pageList: getElement("pageList"),
    pageFilter: getElement("pageFilter"),
    finalCanvas: getElement("finalCanvas"),
    finalText: getElement("finalText"),
    comparedCanvas: getElement("compareCanvas"),
    comparedText: getElement("compareText"),
    comparedCaption: getElement("compareCaption"),
    versionStrip: getElement("versionStrip"),
    comparisonTableBody: getElement("diffBody"),
    clipboardSummary: getElement("clipInfo"),
    controlCodeInfo: getElement("codeInfo") ?? addControlCodeInfo(),
    cursorColumn: getElement("curX"),
    cursorRow: getElement("curY"),
    cursorHexInput: getElement("curHex"),
    cursorHexWithParity: getElement("curParity"),
    pageNumberInput: getElement("pageNum"),
    subcodeInput: getElement("subcode"),
    subpagePlaceInput: getElement("subpagePlace") ?? addSubpagePlaceControl(),
    characterMap: getElement("charMap"),
    colorCodes: getElement("colorCodes"),
    highlightMissingOptions: getElement("optMissing"),
    revealOption: getElement("optReveal"),
    controlCodesOption: getElement("optControlCodes") ?? addControlCodesOption(),
    spellingOption: getElement("optSpelling"),
    splitOption: getElement("optSplit"),
    groupOption: getElement("optGroup"),
    removeCheckedButton: getElement("removeCheckedButton"),
};

const getDisplayOptions = () => ({
    highlightMissingRows: elements.highlightMissingOptions.checked,
    revealConcealed: elements.revealOption.checked,
    showControlCodes: elements.controlCodesOption.checked
});

const getSelectedPage = () => editorState.pages[editorState.selectedPageIndex];
const getComparedVersion = () => getSelectedPage().versions[editorState.comparedVersionIndex];
const getComparedRows = () => getComparedVersion().rows;
const comparedVersionLabel = () => `version ${editorState.comparedVersionIndex + 1}`;

const announceStatus = message => { elements.statusBar.textContent = message };

// When comparing, 2 rolls will match when all 40 bytes match
const rowsMatch = (firstRow, secondRow) => firstRow.join(",") === secondRow.join(",");

const clampColumn = column => Math.max(0, Math.min(COLUMN_COUNT - 1, column));
const clampRow = row => Math.max(0, Math.min(ROW_COUNT - 1, row));


const getSelectionBounds = selection => ({
    left: Math.min(selection.anchorColumn, selection.endColumn),
    top: Math.min(selection.anchorRow, selection.endRow),
    right: Math.max(selection.anchorColumn, selection.endColumn),
    bottom: Math.max(selection.anchorRow, selection.endRow)
});

const singleCellSelection = (column, row) => ({
    anchorColumn: column,
    anchorRow: row,
    endColumn: column,
    endRow: row
})


// & Create snapshot of current page before making a change so that the change can be undone if requested
function saveUndoStep() {
    editorState.undoHistory.push(editorState.finalPageRows.map(rowBytes => rowBytes ? rowBytes.slice() : null));
    if (editorState.undoHistory.length > MAX_UNDO_STEPS) editorState.undoHistory.shift();

    // Every change will start here, so the current page will be "edited"
    rememberEdits();
}


// & Keep this entry's final page, so switching away and back doesn't lose the edits
function rememberEdits() {
    const page = getSelectedPage();
    if (page) editorState.editedPageRows.set(pageKey(page), editorState.finalPageRows);
    editorState.hasUnsavedChanges = true;
}


// & Undo previous change
function undoLastChange() {

    // If there is no change to undo
    if (editorState.undoHistory.length === 0) {
        announceStatus("Nothing to undo.");
        return;
    }

    const step = editorState.undoHistory.pop();
    editorState.finalPageRows = step;

    // Undoing a paste from another sample takes its record back to what it was
    if ("otherSampleRowsBefore" in step) {
        const key = pageKey(getSelectedPage());
        if (step.otherSampleRowsBefore.size) editorState.rowsFromOtherSamples.set(key, step.otherSampleRowsBefore);
        else editorState.rowsFromOtherSamples.delete(key);
    }

    // Undoing an import also takes the page's "imported from" note back to what it was
    if ("importedBefore" in step) {
        const key = pageKey(getSelectedPage());
        if (step.importedBefore) editorState.importedPages.set(key, step.importedBefore);
        else editorState.importedPages.delete(key);
    }
    rememberEdits();
    renderEverything();
    announceStatus("Undid previous change.")
}


// & Copy values from compared version into final version (the colors and graphics mode in effect at a column (e.g. { foreground: 3, background: 4, isMosaic: true, isSeparated: false })
// * NOTE: A byte such as 0x61 shows as "a" or as a block graphic depending on the control codes to its left in the row
function attributesBefore(rowBytes, column) {
    const attributes = { foreground: WHITE, background: BLACK, isMosaic: false, isSeparated: false };
    for (let index = 0; index < column; index++) {
        const byteValue = rowBytes[index] & SEVEN_BIT_MASK;
        if (isAlphaColorCode(byteValue)) {
            attributes.foreground = byteValue;
            attributes.isMosaic = false;
        } else if (isMosaicColorCode(byteValue)) {
            attributes.foreground = byteValue - ControlCode.MOSAIC_BLACK;
            attributes.isMosaic = true;
        } else if (byteValue === ControlCode.CONTIGUOUS_MOSAIC) {
            attributes.isSeparated = false;
        } else if (byteValue === ControlCode.SEPARATED_MOSAIC) {
            attributes.isSeparated = true;
        } else if (byteValue === ControlCode.NEW_BACKGROUND) {
            attributes.background = attributes.foreground;   // * New background takes the current foreground color
        } else if (byteValue === ControlCode.BLACK_BACKGROUND) {
            attributes.background = BLACK;
        }
    }
    return attributes;
}


// & Control codes that change a row from one set of attributes to another (e.g. [0x14, 0x1d, 0x13] for yellow mosaics on a blue background)
function codesToSwitch(fromAttributes, toAttributes) {
    const codes = [];
    const current = { ...fromAttributes };
    const colorCode = (color, isMosaic) => color + (isMosaic ? ControlCode.MOSAIC_BLACK : 0);

    if (toAttributes.background !== current.background) {
        if (toAttributes.background === BLACK) {
            codes.push(ControlCode.BLACK_BACKGROUND);
        } else {

            // "New Background" uses the foreground color, so switch to the background color first
            if (current.foreground !== toAttributes.background || current.isMosaic !== toAttributes.isMosaic) {
                codes.push(colorCode(toAttributes.background, toAttributes.isMosaic));
                current.foreground = toAttributes.background;
                current.isMosaic = toAttributes.isMosaic;
            }
            codes.push(ControlCode.NEW_BACKGROUND);
        }
    }
    if (toAttributes.isMosaic && toAttributes.isSeparated !== current.isSeparated) {
        codes.push(toAttributes.isSeparated ? ControlCode.SEPARATED_MOSAIC : ControlCode.CONTIGUOUS_MOSAIC);
    }
    if (toAttributes.foreground !== current.foreground || toAttributes.isMosaic !== current.isMosaic) {
        codes.push(colorCode(toAttributes.foreground, toAttributes.isMosaic));
    }
    return codes;
}


// & True if any byte would draw something (not a space or a control code)
const hasVisibleCharacters = rowBytes => rowBytes.some(byteValue => (byteValue & SEVEN_BIT_MASK) > SPACE);


// & After new bytes that end just before 'column', put the row back into the mode it had there before the change so the rest of the row keeps its original look
/*
* NOTE: The code is only written over a space.
* This Returns false if it was needed but there was no space for it
*/
function switchBackAfter(rowBytes, originalBytes, column) {
    if (column >= COLUMN_COUNT) return true;
    const codes = codesToSwitch(attributesBefore(rowBytes, column), attributesBefore(originalBytes, column));
    if (codes.length === 0) return true;

    const cells = rowBytes.slice(column, column + codes.length);
    if (cells.length !== codes.length || !cells.every(byteValue => byteValue === SPACE)) return false;
    codes.forEach((code, index) => { rowBytes[column + index] = code; });
    return true;
}


// & Copy the selection from whichever view it was last made in
function copyLatestSelection() {
    if (editorState.lastSelected === "final" && editorState.finalSelection) copyFinalSelection();
    else copySelection();
}


// & Copy characters selected on the final page. The clipboard stays filled when another page is selected
function copyFinalSelection() {
    if (!editorState.finalSelection) {
        announceStatus("Drag across the final page to select characters first.");
        return;
    }
    copyRegion(editorState.finalPageRows, editorState.finalSelection, `the final page of ${pageLabel(getSelectedPage())}`);
}


function copySelection() {
    if (!editorState.selection) {
        announceStatus("Select characters in the compared version first.")
        return;
    }
    copyRegion(getComparedRows(), editorState.selection, comparedVersionLabel());
}


// & Put a rectangle of characters on the editor's clipboard (and plain text on the system clipboard)
function copyRegion(sourceRows, selection, sourceLabel) {
    const bounds = getSelectionBounds(selection);
    const comparedRows = sourceRows;
    const copiedRows = [];

    // This is per row for color and mosaic mode at the selection's left edge
    const startAttributes = [];

    for (let rowNumber = bounds.top; rowNumber <= bounds.bottom; rowNumber++) {
        const rowBytes = comparedRows[rowNumber];
        copiedRows.push(rowBytes ? rowBytes.slice(bounds.left, bounds.right + 1) : null);
        startAttributes.push(rowBytes ? attributesBefore(rowBytes, bounds.left) : null);
    }

    editorState.clipboard = {
        sourceColumn: bounds.left,
        sourceRow: bounds.top,
        width: bounds.right - bounds.left + 1,
        height: bounds.bottom - bounds.top + 1,
        rows: copiedRows,
        startAttributes,
        sourceFileName: editorState.sourceFileName,
        sourcePage: pageLabel(getSelectedPage()),
        copiedAt: Date.now()
    };
    shareClipboard(editorState.clipboard);

    // Put plain text version of page contents in clipboard
    const plainText = copiedRows.map(rowBytes => rowBytes ? rowToPlainText(rowBytes) : "").join("\n");
    navigator.clipboard?.writeText(plainText).catch(() => { });

    editorState.showPastePreview = true;
    renderClipboardSummary();
    renderPageViews();

    const { width, height } = editorState.clipboard;
    announceStatus(`Copied ${width} × ${height} characters from ${sourceLabel}, row ${bounds.top}, column ${bounds.left}. Select another page and paste.`);
}


// & Paste content copied to the clipboard
function pasteClipboard(targetColumn, targetRow) {
    takeNewerSharedClipboard();
    const clipboard = editorState.clipboard;

    if (!clipboard) {
        announceStatus("Nothing copied yet.");
        return;
    }

    saveUndoStep();

    // Rows pasted from a different sample are recorded for the JSON export. Undo puts the record back as it was
    const key = pageKey(getSelectedPage());
    const fromOtherSample = isFromOtherSample(clipboard) ? `${clipboard.sourceFileName}, ${clipboard.sourcePage}` : null;
    if (fromOtherSample) editorState.undoHistory.at(-1).otherSampleRowsBefore = new Map(editorState.rowsFromOtherSamples.get(key) ?? []);

    let pastedCount = 0;
    const rowsWithAddedCodes = [];
    const rowsWithoutRoom = [];

    clipboard.rows.forEach((copiedBytes, rowOffset) => {
        const destinationRow = targetRow + rowOffset;
        if (!copiedBytes || destinationRow >= ROW_COUNT) return;

        const destinationBytes = getOrCreateFinalRow(destinationRow);
        const originalBytes = destinationBytes.slice();
        if (fromOtherSample) {
            if (!editorState.rowsFromOtherSamples.has(key)) editorState.rowsFromOtherSamples.set(key, new Map());
            editorState.rowsFromOtherSamples.get(key).set(destinationRow, fromOtherSample);
        }
        copiedBytes.forEach((byteValue, columnOffset) => {
            const destinationColumn = targetColumn + columnOffset;

            if (destinationColumn < COLUMN_COUNT) {
                destinationBytes[destinationColumn] = byteValue;
                pastedCount++
            }
        });

        const wantedAttributes = clipboard.startAttributes?.[rowOffset];
        if (!wantedAttributes || !hasVisibleCharacters(copiedBytes)) return;

        // Before the paste: add the color or mosaic code the copied characters had to their left so block graphics stay block graphics
        // * A control code shows as a space
        const codesBefore = codesToSwitch(attributesBefore(destinationBytes, targetColumn), wantedAttributes);
        if (codesBefore.length) {
            const firstCodeColumn = targetColumn - codesBefore.length;
            if (firstCodeColumn < 0) {
                rowsWithoutRoom.push(destinationRow);
            } else {
                codesBefore.forEach((code, index) => { destinationBytes[firstCodeColumn + index] = code; });
                rowsWithAddedCodes.push(destinationRow);
            }
        }

        // After the paste: switch back so the rest of the row (and anything typed there later) looks the way it did
        switchBackAfter(destinationBytes, originalBytes, targetColumn + copiedBytes.length);
    });

    // The copy is still there for another pste job
    editorState.showPastePreview = false;
    renderEverything();
    let message = `Pasted: ${pastedCount} character${pastedCount === 1 ? "" : "s"} at row ${targetRow}, column ${targetColumn}`
        + (fromOtherSample ? ` from ${fromOtherSample}.` : ".");
    if (rowsWithAddedCodes.length) {
        message += ` Added color/mosaic codes just left of the paste on row(s) ${rowsWithAddedCodes.join(", ")} so it looks the same as the copy.`;
    }
    if (rowsWithoutRoom.length) {
        message += ` Row(s) ${rowsWithoutRoom.join(", ")} had no room for the color/mosaic codes before column ${targetColumn}; paste a few columns further right.`;
    }
    announceStatus(message);
}


// & If data from comparison page is pasted in the same position as the editing page
function pasteAtOriginalPosition() {
    takeNewerSharedClipboard();
    if (editorState.clipboard) {
        pasteClipboard(editorState.clipboard.sourceColumn, editorState.clipboard.sourceRow);
    } else {
        announceStatus("Nothing copied yet.")
    }
}

const visibleCharacterCount = rowBytes => rowBytes.filter(byteValue => (byteValue & SEVEN_BIT_MASK) > SPACE).length;


// Two copies of a row count as the same text if no more than this share of their characters differ or no more than a couple of characters on short rows
const SAME_ROW_TEXT_LIMIT = 0.35;
const SAME_ROW_TEXT_ALLOWANCE = 2;

// & Skip parity failures and shared spaces if two copies of a row carry the same text, which also allows for errors
function isSameRowText(firstCopy, secondCopy) {
    let compared = 0;
    let different = 0;
    for (let column = 0; column < COLUMN_COUNT; column++) {
        if (firstCopy.badColumns.includes(column) || secondCopy.badColumns.includes(column)) continue;
        const firstByte = firstCopy.rowBytes[column] & SEVEN_BIT_MASK;
        const secondByte = secondCopy.rowBytes[column] & SEVEN_BIT_MASK;
        if (firstByte === SPACE && secondByte === SPACE) continue;
        compared++;
        if (firstByte !== secondByte) different++;
    }
    return different <= Math.max(SAME_ROW_TEXT_ALLOWANCE, compared * SAME_ROW_TEXT_LIMIT);
}


// & Build the final page from the versions, one row at a time
/*
* First, sort the copites of the row into families of the same text and keep the one with the mot copies.
* Next, inside that family, iterate each character and vote on it. Each chaeracter is whichever value most page copies agree on
* If a row only turns up a few transmissions, the row is dropped (unless its copies agree often enough to be real).
*/
const MIN_VERSIONS_TO_DROP_STRAY_ROWS = 4;

// Applies to the typical number of copies per row
const STRAY_ROW_SHARE = 0.4;

// ^ A row whose copies agree this many times is kept however rarely it arrived
// * Some captures lose the same rows almost every cycle (1984 TBS: P102's row 19 arrived 11 times in 596 transmissions, while most rows arrived about 340 times),
// * and a stray row from another page rarely turns up with the same text this often
const KEEP_ROW_COPIES = 8;

function buildFinalPageFromVersions(versions) {
    // Copies marked as blends of two subpages only count for a row no clean copy has
    const copiesByRow = Array.from({ length: ROW_COUNT }, (_, rowNumber) => {
        const withRow = versions.filter(version => version.rows[rowNumber]);
        const clean = withRow.filter(version => !version.isBlend);
        return (clean.length ? clean : withRow)
            .map(version => ({ rowBytes: version.rows[rowNumber], badColumns: version.parityErrors?.[rowNumber] ?? [] }));
    });

    // Typical number of copies a real row has in these versions (median over the rows received at all)
    const rowCounts = copiesByRow.slice(1).map(copies => copies.length).filter(Boolean).sort((first, second) => first - second);
    const typicalCopies = rowCounts.length ? rowCounts[Math.floor(rowCounts.length / 2)] : 0;
    const dropStrayRows = versions.length >= MIN_VERSIONS_TO_DROP_STRAY_ROWS;

    return copiesByRow.map((copies, rowNumber) => {
        if (copies.length === 0) return null;

        const families = [];
        for (const copy of copies) {
            const family = families.find(candidate => isSameRowText(candidate[0], copy));
            if (family) family.push(copy);
            else families.push([copy]);
        }
        const winningFamily = families.reduce((best, family) =>
            family.length > best.length
                || (family.length === best.length && visibleCharacterCount(family[0].rowBytes) > visibleCharacterCount(best[0].rowBytes))
                ? family : best);

        if (dropStrayRows && rowNumber > 0 && winningFamily.length < typicalCopies * STRAY_ROW_SHARE
            && winningFamily.length < KEEP_ROW_COPIES) return null;

        return Array.from({ length: COLUMN_COUNT }, (_, column) => {
            const votes = new Map();   // byte → score
            for (const { rowBytes, badColumns } of winningFamily) {
                const byteValue = rowBytes[column] & SEVEN_BIT_MASK;
                const weight = badColumns.includes(column) ? 0.001 : 1;
                votes.set(byteValue, (votes.get(byteValue) ?? 0) + weight);
            }
            let winner = SPACE;
            let bestScore = -1;
            for (const [byteValue, score] of votes) {

                // On a tie, prefer a character over a space because text gets lost far more often than it appears
                if (score > bestScore || (score === bestScore && winner === SPACE && byteValue !== SPACE)) {
                    winner = byteValue;
                    bestScore = score;
                }
            }
            return winner;
        });
    });
}


// ! Rows that rarely came through
/*
* Some captures lose certain rows of a page almost every time (1985-02 WTBS: P101's row 10 arrived in 4 of 140 copies, P103's row 7 in 2 of 30),
* so voting drops them as strays. Here, a row the vote dropped comes back if its copies are real:
*   - at least 2 copies that agree almost exactly, and most of the row's copies (random damage doesn't repeat)
*   - its text isn't another row of the same page (a copy whose row number was damaged)
*   - and no other page or subpage has it at that row (a row from another page with a damaged magazine or page number)
*/
const RARE_ROW_MIN_COPIES = 2;
const RARE_ROW_AGREEMENT = 0.1;    // Share of characters that may differ between copies that agree
const RARE_ROW_AGREEING_SHARE = 0.5;   // ...and they must be at least this share of the copies of the row (on a badly damaged capture, a few garbled copies can agree among many that don't)

// & Share of characters that differ between two copies of a row, skipping parity failures and shared spaces
function rowDifference(firstCopy, secondCopy) {
    let compared = 0;
    let different = 0;
    for (let column = 0; column < COLUMN_COUNT; column++) {
        if (firstCopy.badColumns.includes(column) || secondCopy.badColumns.includes(column)) continue;
        const firstByte = firstCopy.rowBytes[column] & SEVEN_BIT_MASK;
        const secondByte = secondCopy.rowBytes[column] & SEVEN_BIT_MASK;
        if (firstByte === SPACE && secondByte === SPACE) continue;
        compared++;
        if (firstByte !== secondByte) different++;
    }
    return compared ? different / compared : 0;
}

// & Every copy of every row in the capture, by row number, to tell whether a row turns up on other pages. Built once per capture
let rowCopiesIndex = null;
function rowCopiesByRowNumber() {
    if (rowCopiesIndex?.source === editorState.decodedPages) return rowCopiesIndex.byRow;
    const byRow = Array.from({ length: ROW_COUNT }, () => []);
    for (const page of editorState.decodedPages) {
        for (const version of page.versions) {
            version.rows.forEach((rowBytes, rowNumber) => {
                if (rowBytes && rowNumber > 0 && hasVisibleCharacters(rowBytes)) {
                    byRow[rowNumber].push({ receivedAt: version.receivedAt, rowBytes, badColumns: version.parityErrors?.[rowNumber] ?? [] });
                }
            });
        }
    }
    rowCopiesIndex = { source: editorState.decodedPages, byRow };
    return byRow;
}

// & Put back rows of an entry's voted page that were dropped as strays but are real (see above)
function addRareRows(versions, pageRows) {
    const ownTransmissions = new Set(versions.map(version => version.receivedAt));
    const result = pageRows.slice();
    for (let rowNumber = 1; rowNumber < ROW_COUNT; rowNumber++) {
        if (result[rowNumber]) continue;
        const copies = versions.filter(version => version.rows[rowNumber])
            .map(version => ({ rowBytes: version.rows[rowNumber], badColumns: version.parityErrors?.[rowNumber] ?? [] }));
        if (copies.length < RARE_ROW_MIN_COPIES) continue;

        // The copies that agree best: start from each copy in turn and keep the largest close-agreeing set
        let agreeing = [];
        for (const start of copies) {
            const close = copies.filter(copy => rowDifference(copy, start) <= RARE_ROW_AGREEMENT);
            if (close.length > agreeing.length) agreeing = close;
        }
        if (agreeing.length < RARE_ROW_MIN_COPIES || agreeing.length < copies.length * RARE_ROW_AGREEING_SHARE) continue;
        const rowBytes = buildFinalPageFromVersions(agreeing.map(copy => ({ rows: { [rowNumber]: copy.rowBytes }, parityErrors: { [rowNumber]: copy.badColumns } })))[rowNumber];
        if (!rowBytes || !hasVisibleCharacters(rowBytes)) continue;
        const candidate = { rowBytes, badColumns: [] };

        // Another row of this page with its row number damaged
        if (result.some((other, otherRow) => other && otherRow !== rowNumber && isSameRowText({ rowBytes: other, badColumns: [] }, candidate))) continue;

        // A row from another page or subpage
        if (rowCopiesByRowNumber()[rowNumber].some(copy => !ownTransmissions.has(copy.receivedAt) && isSameRowText(copy, candidate))) continue;

        result[rowNumber] = rowBytes;
    }
    return result;
}


// & This is needed because in bit 7, WST transmits each byte with odd parity
function addOddParityBit(byteValue) {
    const sevenBitValue = byteValue & SEVEN_BIT_MASK;
    let setBitCount = 0;
    for (let bitIndex = 0; bitIndex < 7; bitIndex++) setBitCount += (sevenBitValue >> bitIndex) & 1;
    return setBitCount % 2 === 0 ? sevenBitValue | PARITY_BYTE : sevenBitValue;
}

const toHexString = byteValue => byteValue.toString(16).toUpperCase().padStart(2, "0");

// & The subpage number shown and exported: the place set by hand when there is one, otherwise the editor's own number
// * (Exports used "subpage" alone, so subpages put in order by hand came out with their old numbers and subcodes)
const shownSubpage = page => page.orderPlace ?? page.subpage;
const shownSubcode = page => page.orderedByHand ? subcodeForPlace(page.orderPlace) : page.subcode;

// & Label for page, subpage, or page transmission
function pageLabel(page) {
    let label = `P${page.number}`;
    if (shownSubcode(page)) label += `/${shownSubcode(page)}`;
    if (shownSubpage(page)) label += ` subpage ${shownSubpage(page)}`;
    if (page.transmission) label += ` #${page.transmission}`;
    return label;
}

// & How a subpage is named in the list: its subcode, or "Subpage 2" when it was separated by content
function subpageName(page) {
    if (page.orderPlace) return `Subpage ${page.orderPlace}`;
    if (!page.subpage) return page.subcode;
    const hasOwnSubcode = page.subcode && page.subcode !== "0000";
    return hasOwnSubcode ? `${page.subcode} · ${page.subpage}` : `Subpage ${page.subpage}`;
}

// & Safe file name for exports, e.g. "P129-0000-subpage-2" or "P199-0000-3"
const exportFileName = page => pageLabel(page).replace(/[\/ #]+/g, "-");

// & How many entries share a page's number. Counted once per page list (counting for each entry took a second or more per redraw
// & on a big capture such as 1993-01-31, as every entry scanned the whole list)
let subpageCounts = { pages: null, length: 0, counts: new Map() };
function subpageCount(page) {
    if (subpageCounts.pages !== editorState.pages || subpageCounts.length !== editorState.pages.length) {
        const counts = new Map();
        editorState.pages.forEach(otherPage => counts.set(otherPage.number, (counts.get(otherPage.number) ?? 0) + 1));
        subpageCounts = { pages: editorState.pages, length: editorState.pages.length, counts };
    }
    return subpageCounts.counts.get(page.number) ?? 0;
}

// ^ Skipping redraws that would come out the same: the page list and the version thumbnails don't change while typing on the final
// ^ page, so they're only rebuilt when something they show has changed
let lastPageListState = null;
let lastThumbnailState = null;
const pageListState = () => [
    editorState.pages, editorState.pages.length, editorState.pages.reduce((total, page) => total + page.versions.length, 0),
    elements.pageFilter.value.trim(), editorState.selectedPageIndex,
    [...editorState.checkedPageKeys].join(), [...editorState.editedPageRows.keys()].join()
];
const sameState = (first, second) => Boolean(first && second && first.length === second.length && first.every((value, index) => value === second[index]));


// & Text for an entry in the page list. Under a "P199 ..." heading, the page number is already shown, so the entry only needs its subcode or transmission. If also on its own, it needs the page number as well
function entryLabel(page, isUnderHeading) {
    if (isUnderHeading) return page.transmission ? `#${page.transmission}` : subpageName(page);
    return page.transmission ? `P${page.number} #${page.transmission}` : `P${page.number}`;
}


// & Render the interface
// ^ The rows of the page list, by entry index, so a change to one entry (selected, ticked, edited) only redraws that row
let pageListRows = new Map();

function renderPageList() {
    const state = pageListState();
    if (sameState(state, lastPageListState)) return;
    const structureChanged = !sameState(state.slice(0, 4), lastPageListState?.slice(0, 4));
    lastPageListState = state;

    // Only the selection, ticks or edits changed: update just the rows whose look changed
    if (!structureChanged) {
        pageListRows.forEach((row, pageIndex) => {
            const flags = listRowFlags(row.key, pageIndex);
            if (flags.isSelected !== row.isSelected || flags.isChecked !== row.isChecked || flags.isEdited !== row.isEdited) fillListRow(row, pageIndex, flags);
        });
        renderRemoveCheckedButton();
        return;
    }

    const filterText = elements.pageFilter.value.trim();
    elements.pageList.innerHTML = "";
    pageListRows = new Map();
    let previousNumber = null;

    editorState.pages.forEach((page, pageIndex) => {
        if (filterText && !page.number.startsWith(filterText)) return;

        const subpages = subpageCount(page);
        const isSubpage = subpages > 1;

        if (isSubpage && page.number !== previousNumber) {
            const heading = document.createElement("div");
            heading.className = "list-group-item small fw-semibold";
            heading.textContent = `P${page.number} · ${subpages} ${page.transmission ? "transmissions" : "subpages"}`;
            elements.pageList.append(heading);
        }

        previousNumber = page.number;

        // For each row: a checkbox for removing several pages at once and a button that opens the page
        const listRow = document.createElement("div");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.addEventListener("click", event => toggleChecked(pageIndex, checkbox.checked, event.shiftKey));
        const button = document.createElement("button");
        button.type = "button";
        button.className = "flex-grow-1 d-flex justify-content-between gap-2 border-0 bg-transparent p-0 text-reset text-start";
        button.addEventListener("click", () => selectPage(pageIndex));
        listRow.append(checkbox, button);

        const row = { page, key: pageKey(page), isSubpage, listRow, checkbox, button };
        fillListRow(row, pageIndex, listRowFlags(row.key, pageIndex));
        pageListRows.set(pageIndex, row);
        elements.pageList.append(listRow);
    });

    renderRemoveCheckedButton();
}

// & Whether a list entry is selected, ticked and edited
const listRowFlags = (key, pageIndex) => ({
    isSelected: pageIndex === editorState.selectedPageIndex,
    isChecked: editorState.checkedPageKeys.has(key),
    isEdited: editorState.editedPageRows.has(key)
});

// & Fill in one row of the page list
function fillListRow(row, pageIndex, { isSelected, isChecked, isEdited }) {
    const { page, isSubpage, listRow, checkbox, button } = row;
    const versionCount = page.versions.length;

    let spokenLabel = `Page ${page.number}`;
    if (page.transmission) spokenLabel += `, transmission ${page.transmission}${page.subpage ? `, subpage ${page.subpage}` : ""}`;
    else if (isSubpage) spokenLabel += `, ${shownSubpage(page) ? `subpage ${shownSubpage(page)}` : `subpage ${page.subcode}`}, ${versionCount} version${versionCount > 1 ? "s" : ""}`;
    else spokenLabel += `, ${versionCount} version${versionCount > 1 ? "s" : ""}`;
    if (isEdited) spokenLabel += ", edited";

    listRow.className = "list-group-item d-flex align-items-center gap-2" + (isSelected ? " active" : "") + (isSubpage ? " ps-4" : "");
    checkbox.className = "form-check-input m-0 flex-shrink-0";
    checkbox.checked = isChecked;
    checkbox.setAttribute("aria-label", `Select ${spokenLabel}`);
    button.setAttribute("aria-current", isSelected ? "true" : "false");
    button.setAttribute("aria-label", spokenLabel);
    button.innerHTML = `
        <span>${entryLabel(page, isSubpage)}</span>
        <span class="text-nowrap">${page.transmission ? (page.subpage ? `subpage ${page.subpage}` : `sub ${page.subcode}`) : `${versionCount} version${versionCount > 1 ? "s" : ""}`}${isEdited ? " · edited" : ""}</span>
        `;
    Object.assign(row, { isSelected, isChecked, isEdited });
}


// & Tick or untick an entry. Shift-click ticks everything between it and the last one clicked
function toggleChecked(pageIndex, isChecked, extendRange) {
    const filterText = elements.pageFilter.value.trim();
    const isShown = page => !filterText || page.number.startsWith(filterText);

    let firstIndex = pageIndex;
    let lastIndex = pageIndex;
    if (extendRange && editorState.lastCheckedIndex !== null) {
        firstIndex = Math.min(pageIndex, editorState.lastCheckedIndex);
        lastIndex = Math.max(pageIndex, editorState.lastCheckedIndex);
    }

    for (let index = firstIndex; index <= lastIndex; index++) {
        const page = editorState.pages[index];

        // Don't tick pages hidden by the filter
        if (!isShown(page)) continue;
        if (isChecked) editorState.checkedPageKeys.add(pageKey(page));
        else editorState.checkedPageKeys.delete(pageKey(page));
    }

    editorState.lastCheckedIndex = pageIndex;
    renderPageList();
}


// & Show how many entries are ticked on the "Remove checked" button
function renderRemoveCheckedButton() {
    const button = elements.removeCheckedButton;
    if (!button) return;
    button.disabled = editorState.checkedPageKeys === 0;
    button.querySelector(".checked-count").textContent = editorState.checkedPageKeys.size;
}


// & Render version thumbnails
function renderVersionThumbnails() {
    const page = getSelectedPage();
    const options = getDisplayOptions();
    const state = [page, page.versions, page.versions.length, page.baseVersionIndex, editorState.comparedVersionIndex,
        options.highlightMissingRows, options.revealConcealed];
    if (sameState(state, lastThumbnailState)) return;
    lastThumbnailState = state;
    elements.versionStrip.innerHTML = "";
    getSelectedPage().versions.forEach((version, versionIndex) => {
        const receivedRowCount = version.rows.filter(Boolean).length;
        const isFinalSource = versionIndex === getSelectedPage().baseVersionIndex;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "editor-version-thumbnails";
        button.setAttribute("aria-pressed", versionIndex === editorState.comparedVersionIndex);
        button.setAttribute("aria-label", `Version ${versionIndex + 1}, ${receivedRowCount} of ${ROW_COUNT} rows received${isFinalSource ? ", final page copied from this version" : ""}`);

        const thumbnail = document.createElement("canvas");
        drawPage(thumbnail, version.rows, { ...getDisplayOptions(), showControlCodes: false });
        button.append(thumbnail);
        button.insertAdjacentHTML("beforeend",
            `<div class="small mt-1">v${versionIndex + 1} · ${receivedRowCount}/${ROW_COUNT} rows${sentAsLabel(version, getSelectedPage().number)}${isFinalSource ? " · final" : ""}</div>`
        );

        button.addEventListener("click", () => {
            editorState.comparedVersionIndex = versionIndex;
            renderEverything();
        });

        elements.versionStrip.append(button);
    });
}

// & For a copy of a page sent under many page numbers: which number it came under, if not this one
function sentAsLabel(version, pageNumber) {
    if (version.sentAs === undefined) return "";
    if (version.sentAs === null) return " · header damaged";
    if (version.sentAsGuessed) return ` · header damaged, likely P${version.sentAs}`;
    return version.sentAs !== pageNumber ? ` · sent as P${version.sentAs}` : "";
}

// & List rows where the compared version could fill a gap or differs from final page
function renderRowComparisonTable() {
    const tableBody = elements.comparisonTableBody;
    tableBody.innerHTML = "";
    const comparedRows = getComparedRows();
    let listedRowCount = 0;

    for (let rowNumber = 0; rowNumber < ROW_COUNT; rowNumber++) {
        const finalRow = editorState.finalPageRows[rowNumber];
        const comparedRow = comparedRows[rowNumber];
        if (!comparedRow) continue;

        const isMissingFromFinal = !finalRow;
        const differsFromFinal = finalRow && !rowsMatch(finalRow, comparedRow);
        if (!isMissingFromFinal && !differsFromFinal) continue;
        listedRowCount++;

        const tableRow = document.createElement("tr");
        tableRow.className = isMissingFromFinal ? "row-missing" : "row-differs";
        tableRow.innerHTML = `
        <th scope="row">${rowNumber}</th>
        <td>${isMissingFromFinal ? "Missing" : "Has a different row"}</td>
        <td>Received</td>
        <td class="text-end">
            <button class="btn btn-sm btn-outline-primary">Use this row</button>
        </td>
        `;

        tableRow.querySelector("button").addEventListener("click", () => {
            saveUndoStep();
            editorState.finalPageRows[rowNumber] = comparedRow.slice();
            announceStatus(`Row ${rowNumber} copied from ${comparedVersionLabel()}`);
            renderEverything();
        });

        tableBody.append(tableRow);
    }

    if (listedRowCount === 0) {
        tableBody.innerHTML = `
        <tr>
            <td colspan="4">Final page already has everything this version has.</td>
        </tr>
        `;
    }
}


// & Render the inspector
function renderInspector() {
    const comparedVersion = getComparedVersion();
    elements.pageNumberInput.value = getSelectedPage().number;
    elements.subcodeInput.value = comparedVersion.subcode ?? "";
    const page = getSelectedPage();
    const subpages = page.transmission ? [] : orderableSubpages(editorState.pages, page.number);
    const subpageCount = subpages.length;
    // Its place among its page number's subpages, as listed (which is also its number once put in order by hand)
    if (document.activeElement !== elements.subpagePlaceInput) {
        elements.subpagePlaceInput.value = subpageCount > 1 ? String(subpages.indexOf(page) + 1) : "";
    }
    elements.subpagePlaceInput.max = String(subpageCount);
    elements.subpagePlaceInput.disabled = subpageCount < 2;
    const resetButton = getElement("subpageOrderReset");
    if (resetButton) resetButton.disabled = !editorState.subpageOrder.has(page.number);
    renderCursorDetails();
}


// ! What a control code does
// * Set-at codes take effect in their own cell, set-after codes from the next cell. A control code's own cell shows as a space
// * (or, under Hold Graphics, as the last block graphic)
const CONTROL_CODE_INFO = {
    0x08: { name: "Flash", effect: "makes the characters after it flash", timing: "after" },
    0x09: { name: "Steady", effect: "stops flashing", timing: "at" },
    0x0a: { name: "End Box", effect: "ends a boxed area (used for subtitles and newsflashes)", timing: "after" },
    0x0b: { name: "Start Box", effect: "starts a boxed area (used for subtitles and newsflashes); it takes two in a row", timing: "after" },
    0x0c: { name: "Normal Size", effect: "goes back to normal-height characters", timing: "at" },
    0x0d: { name: "Double Height", effect: "makes the characters after it twice as tall, covering the row below", timing: "after" },
    0x0e: { name: "Double Width", effect: "makes the characters after it twice as wide (Level 2.5; Level 1 sets ignore it)", timing: "after" },
    0x0f: { name: "Double Size", effect: "makes the characters after it twice as tall and wide (Level 2.5; Level 1 sets ignore it)", timing: "after" },
    0x18: { name: "Conceal", effect: "hides the characters after it until the viewer presses Reveal", timing: "at" },
    0x19: { name: "Contiguous Graphics", effect: "draws block graphics as solid blocks", timing: "at" },
    0x1a: { name: "Separated Graphics", effect: "draws block graphics with gaps between the blocks", timing: "at" },
    0x1b: { name: "Escape", effect: "switches between the primary and second character sets", timing: "after" },
    0x1c: { name: "Black Background", effect: "sets the background back to black", timing: "at" },
    0x1d: { name: "New Background", effect: "makes the background the current foreground color", timing: "at" },
    0x1e: { name: "Hold Graphics", effect: "makes control codes show the last block graphic instead of a space, so a shape can change color without a gap", timing: "at" },
    0x1f: { name: "Release Graphics", effect: "stops Hold Graphics", timing: "after" }
};
const TIMING_TEXT = { at: "Takes effect in its own cell.", after: "Takes effect from the next cell." };

// & The foreground color in effect just before a column of a row (for New Background, which takes that color)
function foregroundColorBefore(rowBytes, column) {
    let color = WHITE;
    for (let index = 0; index < column; index++) {
        const byteValue = rowBytes[index] & SEVEN_BIT_MASK;
        if (isAlphaColorCode(byteValue)) color = byteValue;
        else if (isMosaicColorCode(byteValue)) color = byteValue - ControlCode.MOSAIC_BLACK;
    }
    return color;
}

// & One line saying what's in a cell, and what it does if it's a control code (empty for text and graphics colors)
function describeCell(pageRows, row, column) {
    const where = `Row ${row}, column ${column}`;
    const rowBytes = pageRows?.[row];
    if (!rowBytes) return `${where}: this row wasn't received.`;
    const byteValue = rowBytes[column] & SEVEN_BIT_MASK;
    const hex = toHexString(byteValue);
    if (row === 0 && column < HEADER_CONTROL_COLUMNS) return `${where}: part of the header's page number and control bits, not shown on screen.`;
    if (!isControlCode(byteValue)) return `${where}: "${characterForByte(byteValue)}" (${hex}), not a control code.`;

    // Text and graphics colors aren't described: they're the color codes that can be inserted under the windows
    if (isAlphaColorCode(byteValue) || isMosaicColorCode(byteValue)) return "";
    const info = CONTROL_CODE_INFO[byteValue];
    if (!info) return `${where}: ${hex}, a control code with no meaning in this set.`;
    let effect = info.effect;
    if (byteValue === ControlCode.NEW_BACKGROUND) effect += ` (${COLOR_NAMES[foregroundColorBefore(rowBytes, column)]} here)`;
    return `${where}: ${hex} ${info.name}. ${effect[0].toUpperCase() + effect.slice(1)}. ${TIMING_TEXT[info.timing]}`;
}

// The header's first 8 columns hold the page number, subcode and control bits
const HEADER_CONTROL_COLUMNS = 8;

// ^ The cell the pointer is over in either window ({ window: "final" or "compared", row, column }), or null.
// * Without one, the line describes the cell moved to with the keyboard: the cursor on the final page, or the end of the selection
// * on the compared version. A key press takes over from the pointer until the pointer moves again
let hoveredCell = null;
let keyboardWindow = "final";

function renderControlCodeInfo() {
    if (!elements.controlCodeInfo) return;
    if (editorState.selectedPageIndex < 0) {
        elements.controlCodeInfo.textContent = "";
        return;
    }
    const selection = editorState.selection;
    const cell = hoveredCell
        ?? (keyboardWindow === "compared" && selection
            ? { window: "compared", row: selection.endRow, column: selection.endColumn }
            : { window: "final", ...editorState.cursor });
    const pageRows = cell.window === "compared" ? getComparedRows() : editorState.finalPageRows;
    const label = hoveredCell ? (cell.window === "compared" ? "Compared version" : "Final page")
        : (cell.window === "compared" ? "Compared selection" : "Cursor");
    const description = describeCell(pageRows, cell.row, cell.column);
    elements.controlCodeInfo.textContent = description ? `${label}: ${description}` : "";
}

// & Track the pointer over a window. Over the row-number gutter, nothing is described
function trackHoveredCell(windowName, canvas) {
    canvas.addEventListener("pointermove", event => {
        if (editorState.selectedPageIndex < 0) return;
        const bounds = canvas.getBoundingClientRect();
        const pageWidth = canvas.pageWidth ?? canvas.width;
        const pageX = (event.clientX - bounds.left) / bounds.width * pageWidth;
        const cell = pageX < pageWidth - PAGE_WIDTH ? null : { window: windowName, ...getCellFromPointer(canvas, event) };
        if (cell?.window === hoveredCell?.window && cell?.row === hoveredCell?.row && cell?.column === hoveredCell?.column) return;
        hoveredCell = cell;
        renderControlCodeInfo();
    });
    canvas.addEventListener("pointerleave", () => {
        hoveredCell = null;
        renderControlCodeInfo();
    });

    // Runs before the window's own key handling, which moves the cursor or selection and redraws (and that redraw updates the line)
    canvas.addEventListener("keydown", () => {
        hoveredCell = null;
        keyboardWindow = windowName;
    });
    canvas.addEventListener("pointerdown", () => { keyboardWindow = windowName; });
}

// & Render cursor details
function renderCursorDetails() {
    renderControlCodeInfo();
    const { column, row } = editorState.cursor;
    const byteUnderCursor = editorState.finalPageRows[row]?.[column];
    elements.cursorColumn.textContent = column;
    elements.cursorRow.textContent = row;
    elements.cursorHexInput.value = byteUnderCursor === undefined ? "" : toHexString(byteUnderCursor & SEVEN_BIT_MASK);
    elements.cursorHexWithParity.textContent = byteUnderCursor === undefined ? "--" : toHexString(addOddParityBit(byteUnderCursor));
}


// ! Copying between samples
// * A copy is also kept in the browser's storage for this site, so it can be pasted after opening another sample, after a reload, or in another tab
const SHARED_CLIPBOARD_KEY = "teletextEditorClipboard";

function shareClipboard(clipboard) {
    try {
        localStorage.setItem(SHARED_CLIPBOARD_KEY, JSON.stringify(clipboard));
    } catch {
        // Storage can be full or turned off; copying still works within this tab
    }
}

function readSharedClipboard() {
    try {
        const stored = JSON.parse(localStorage.getItem(SHARED_CLIPBOARD_KEY) ?? "null");
        return stored && Array.isArray(stored.rows) ? stored : null;
    } catch {
        return null;
    }
}

// & Pick up a copy made in another tab, or before this page was reloaded
function takeNewerSharedClipboard() {
    const stored = readSharedClipboard();
    if (stored && (stored.copiedAt ?? 0) > (editorState.clipboard?.copiedAt ?? 0)) {
        editorState.clipboard = stored;
        renderClipboardSummary();
    }
}
window.addEventListener("storage", event => {
    if (event.key === SHARED_CLIPBOARD_KEY) takeNewerSharedClipboard();
});

// A copy from a different capture (a session keeps the name of the capture it came from)
const isFromOtherSample = clipboard => Boolean(clipboard.sourceFileName && editorState.sourceFileName)
    && clipboard.sourceFileName.replace(/(\.session)?\.[^.]+$/, "") !== editorState.sourceFileName.replace(/(\.session)?\.[^.]+$/, "");

// & Render clipboard summary
function renderClipboardSummary() {
    const clipboard = editorState.clipboard;
    elements.clipboardSummary.textContent = clipboard
        ? `Clipboard: ${clipboard.width} × ${clipboard.height} from `
        + (clipboard.sourcePage ? `${clipboard.sourceFileName ? `${clipboard.sourceFileName}, ` : ""}${clipboard.sourcePage}, ` : "")
        + `row ${clipboard.sourceRow}, column ${clipboard.sourceColumn}.`
        : `Drag across the compared version to select characters to copy.`;
}


// & Draw final page and compared version side by side
// & Draw both windows at the next screen refresh. Several changes in a row (a key press moves the cursor and changes the page, and keys
// & can arrive faster than a redraw) are drawn once
let pageViewsPending = false;
function renderPageViews() {
    if (typeof requestAnimationFrame !== "function") {
        drawPageViews();
        return;
    }
    if (pageViewsPending) return;
    pageViewsPending = true;
    requestAnimationFrame(() => {
        if (!pageViewsPending) return;   // already drawn with everything else
        pageViewsPending = false;
        if (editorState.selectedPageIndex >= 0) drawPageViews();
    });
}

// & Draw both windows now
let lastComparedState = null;
function drawPageViews() {
    const clipboard = editorState.clipboard;
    const pastePreview = clipboard && editorState.showPastePreview
        ? {
            column: editorState.cursor.column,
            row: editorState.cursor.row,
            width: clipboard.width,
            height: clipboard.height
        }
        : null;

    drawPage(elements.finalCanvas, editorState.finalPageRows, {
        ...getDisplayOptions(),
        misspellings: finalPageMisspellings(),
        changedCells: changedCellsOf(editorState.finalPageRows, editorState.startingRows),
        cursor: editorState.cursor,
        selection: editorState.finalSelection,
        pastePreview,
        showRowNumbers: true,
        crispText: true
    });

    elements.finalText.textContent = pageToScreenReaderText(editorState.finalPageRows);

    const comparedRows = getComparedRows();
    const rowOutlines = [];

    for (let rowNumber = 0; rowNumber < ROW_COUNT; rowNumber++) {
        const finalRow = editorState.finalPageRows[rowNumber];
        const comparedRow = comparedRows[rowNumber];
        if (!comparedRow) continue;
        if (!finalRow) rowOutlines[rowNumber] = HIGHLIGHT_ROW_MISSING_FROM_FINAL;
        else if (!rowsMatch(finalRow, comparedRow)) rowOutlines[rowNumber] = HIGHLIGHT_ROW_DIFFERS_FROM_FINAL;
    }


    // Typing on the final page usually leaves the compared version looking the same, so it's only drawn again when something it shows
    // has changed (each redraw of a screen-sized canvas costs a lot on a slower computer)
    const comparedOptions = { ...getDisplayOptions(), rowOutlines, selection: editorState.selection, showRowNumbers: true, crispText: true };
    const comparedState = [comparedRows.map(rowBytes => rowBytes ? rowBytes.join() : "").join("|"), JSON.stringify(comparedOptions), elements.comparedCanvas.displayedWidth,
    window.devicePixelRatio, viewerFont.css, crispTextCache.size === 0];
    if (!sameState(comparedState, lastComparedState)) {
        lastComparedState = comparedState;
        drawPage(elements.comparedCanvas, comparedRows, comparedOptions);
    }

    elements.comparedText.textContent = pageToScreenReaderText(comparedRows);
    elements.comparedCaption.textContent = `Compared version: v${editorState.comparedVersionIndex + 1}`;
    renderControlCodeInfo();   // the cell it describes may have changed
}


// & Render everything
// * Done at the next screen refresh, once however many changes came before it: typing quickly on a big capture otherwise queued a
// * full redraw per key, and the characters showed up seconds after they were typed
let everythingPending = false;
function renderEverything() {
    if (editorState.selectedPageIndex < 0) return;
    if (typeof requestAnimationFrame !== "function") {
        renderEverythingNow();
        return;
    }
    if (everythingPending) return;
    everythingPending = true;
    requestAnimationFrame(() => {
        everythingPending = false;
        renderEverythingNow();
    });
}

function renderEverythingNow() {
    if (editorState.selectedPageIndex < 0) return;
    renderPageList();
    drawPageViews();
    pageViewsPending = false;
    renderVersionThumbnails();
    renderRowComparisonTable();
    renderInspector();
    renderImportBar();
}


// & Render character map
function renderCharacterMap() {
    const showMosaics = document.querySelector('input[name="cmSet"]:checked').value === "mosaic";
    elements.characterMap.innerHTML = "";

    for (let byteValue = FIRST_PRINTABLE_BYTE; byteValue <= LAST_BYTE; byteValue++) {
        const hexLabel = `0x${toHexString(byteValue)}`;
        const button = document.createElement("button");
        button.type = "button";
        button.title = hexLabel;
        button.setAttribute("aria-label", showMosaics ? `Mosaic ${hexLabel}` : `${characterForByte(byteValue)} (${hexLabel})`);

        const preview = document.createElement("canvas");
        preview.width = CELL_WIDTH;
        preview.height = CELL_HEIGHT;
        drawCell(prepareCanvasContext(preview), 0, 0, byteValue, WHITE, BLACK, showMosaics, false);
        button.append(preview);

        button.addEventListener("click", () => {
            writeByteAtCursor(byteValue);
            elements.finalCanvas.focus();
        });

        elements.characterMap.append(button);
    }
}


// & Buttons that put a color code at the cursor: text colors, mosaic colors and backgrounds
function renderColorCodeButtons() {
    if (!elements.colorCodes) return;
    elements.colorCodes.innerHTML = "";

    const addGroup = (label, choices) => {
        const group = document.createElement("div");
        group.className = "d-flex flex-wrap align-items-center gap-1 mb-2";
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", `${label} color codes`);

        const heading = document.createElement("span");
        heading.className = "small me-1 page-section-text";
        heading.style.minWidth = "6em";
        heading.textContent = label;
        group.append(heading);

        choices.forEach(({ code, name, content, style }) => {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "btn btn-sm btn-outline-light p-0 border background-button";
            button.style.cssText = `min-width: 2rem; height: 2rem; border-radius: 0.25rem; ${style}; color: #fff`;
            button.innerHTML = content;
            button.title = `${name} (0x${toHexString(code)})`;
            button.setAttribute("aria-label", `Insert ${name} code, 0x${toHexString(code)}`);
            button.addEventListener("click", () => insertControlCode(code, name));
            group.append(button);
        });
        elements.colorCodes.append(group);
    };

    // Convert red to white because black isn't a text or mosaic color
    const colors = [1, 2, 3, 4, 5, 6, 7];
    addGroup("Text", colors.map(color => ({
        code: color,
        name: `${COLOR_NAMES[color]} text`,
        content: `<span aria-hidden="true" style="font-weight: bold">A</span>`,
        style: `background: #000; color: ${PALETTE[color]};`
    })));
    addGroup("Mosaics", colors.map(color => ({
        code: ControlCode.MOSAIC_BLACK + color,
        name: `${COLOR_NAMES[color]} mosaics`,
        content: "",
        style: `background: ${PALETTE[color]};`
    })));
    addGroup("Background", [
        { code: ControlCode.NEW_BACKGROUND, name: "new background (the color set just before it)", content: "New", style: "padding: 0 0.4rem !important;" },
        { code: ControlCode.BLACK_BACKGROUND, name: "black background", content: "Black", style: "padding: 0 0.4rem !important;" }
    ]);
}


// & Write a color code at the cursor. If writing over an existing code, it replaces it, which recolors what follows.
function insertControlCode(code, name) {
    if (editorState.selectedPageIndex < 0) return;
    const { column, row } = editorState.cursor;
    const replacedByte = (editorState.finalPageRows[row]?.[column] ?? SPACE) & SEVEN_BIT_MASK;
    writeByteAtCursor(code);

    let message = `Put the ${name} code at row ${row}, column ${column}. It shows as a space and applies to everything to its right, up to the next color code.`;
    if (replacedByte > SPACE) message += ` It replaced the "${characterForByte(replacedByte)}" that was previously in this position there; undo the change if you need it back.`;
    announceStatus(message);
    elements.finalCanvas.focus();
}


// & Unique key for a list entry, e.g. "199/0000/6" (transmission 6) or "199/0000/all"
// * Separated subpages use their subpageId (the order they were first seen in) which never changes, meaning edits in saved work stay attached even though the list shows them in counter order
const pageKey = page => {
    const subpageId = page.subpageId ?? page.subpage;
    return `${page.number}/${page.subcode ?? ""}${subpageId ? `~${subpageId}` : ""}/${page.transmission ?? "all"}`;
};


// & Build page list (split into transmissions or not), leaving out removed entries
function buildPageList() {
    const separateSubpages = elements.groupOption ? elements.groupOption.checked : true;
    const basePages = separateSubpages ? editorState.groupedPages : editorState.decodedPages;

    const allEntries = !elements.splitOption?.checked
        ? basePages
        : basePages.flatMap(page => {
            if (page.versions.length < 2) return [page];
            return page.versions.map((version, versionIndex) => ({
                ...page,

                // The transmission's place in the capture
                transmission: version.transmissionNumber ?? versionIndex + 1,
                baseVersionIndex: versionIndex
            }));
        });

    // Hide removed entries, and put subpages in the order set by hand
    return withSubpageOrder(allEntries.filter(page => !editorState.removedPageKeys.has(pageKey(page))));
}

// ! Subpage order set by hand
// * The editor orders subpages by their counters (1/5, 2/5) and where they were broadcast. When that comes out wrong (a damaged or
// * missing counter), a subpage can be given its place by hand. The order is kept by entry key, so it survives reopening saved work,
// * and pages put in order this way are exported with subcodes 0001, 0002 and so on, in that order

// & The entries that can be put in order: the subpages of one page number (single transmissions shown on their own aren't)
const orderableSubpages = (pages, number) => pages.filter(page => page.number === number && !page.transmission);

// & Apply the order set by hand: each page number's subpages take the places its subpages had, in the saved order, numbered 1, 2, 3...
function withSubpageOrder(pages) {
    if (editorState.subpageOrder.size === 0) return pages;
    const result = pages.slice();
    for (const [number, keys] of editorState.subpageOrder) {
        const entries = orderableSubpages(result, number);
        if (entries.length < 2) continue;
        const places = entries.map(entry => result.indexOf(entry));
        const position = entry => {
            const index = keys.indexOf(pageKey(entry));
            return index < 0 ? keys.length + entries.indexOf(entry) : index;   // subpages missing from the saved order go last
        };
        entries.slice().sort((first, second) => position(first) - position(second)).forEach((entry, index) => {
            // The place is kept apart from "subpage": for entries told apart by their subcode rather than a subpageId, "subpage" is
            // part of the entry's key (see pageKey), and changing it lost the entry (the editor jumped to the first page) and its edits
            result[places[index]] = { ...entry, orderPlace: index + 1, orderedByHand: true };
        });
    }
    return result;
}

// & Move the selected subpage to a place among its page number's subpages (1 = first). The subpage that had that place swaps with it
function moveSubpageTo(place) {
    const page = getSelectedPage();
    if (!page || page.transmission) return;
    const entries = orderableSubpages(editorState.pages, page.number);
    if (entries.length < 2) {
        announceStatus(`P${page.number} has only one subpage, so there's nothing to put in order.`);
        return;
    }
    const target = Math.min(Math.max(1, Math.round(place)), entries.length);
    const keys = entries.map(pageKey);
    const from = keys.indexOf(pageKey(page));
    if (from < 0 || from === target - 1) return;
    [keys[from], keys[target - 1]] = [keys[target - 1], keys[from]];
    editorState.subpageOrder.set(page.number, keys);
    editorState.hasUnsavedChanges = true;

    const selectedKey = pageKey(page);
    editorState.pages = buildPageList();
    selectPage(Math.max(0, editorState.pages.findIndex(entry => pageKey(entry) === selectedKey)));
    announceStatus(`P${page.number}: moved to subpage ${target} of ${entries.length}. It will export with subcode ${subcodeForPlace(target)}.`);
}

// & For reopening work saved with the first version of hand-set subpage order: a key whose entry no longer exists, ending in "~n", is
// & read as the key without it when that one belongs to an entry told apart by its subcode (no subpageId)
function keyFixerForEarlierSubpageOrder() {
    const entries = [...(editorState.groupedPages ?? []), ...(editorState.decodedPages ?? [])];
    const keys = new Set(entries.map(pageKey));
    const withoutSubpageId = new Set(entries.filter(entry => entry.subpageId === undefined && !entry.subpage).map(pageKey));
    return key => {
        if (keys.has(key)) return key;
        const original = key.replace(/~\d+(\/[^/]*)$/, "$1");
        return original !== key && withoutSubpageId.has(original) ? original : key;
    };
}

// & Put a page number's subpages back in the editor's own order
function resetSubpageOrder() {
    const page = getSelectedPage();
    if (!page || !editorState.subpageOrder.has(page.number)) return;
    editorState.subpageOrder.delete(page.number);
    editorState.hasUnsavedChanges = true;
    const selectedKey = pageKey(page);
    editorState.pages = buildPageList();
    selectPage(Math.max(0, editorState.pages.findIndex(entry => pageKey(entry) === selectedKey)));
    announceStatus(`P${page.number}: subpages are back in the editor's own order.`);
}

// & The subcode a subpage is exported with once put in order by hand: its place, as four digits (place 3 is 0003)
const subcodeForPlace = place => String(place).padStart(4, "0");


// & The final page an entry starts with before any editing
function startingRowsFor(page) {
    if (page.baseVersionIndex !== undefined) {
        return page.versions[page.baseVersionIndex].rows.map(rowBytes => rowBytes ? rowBytes.slice() : null);
    }
    return addRareRows(page.versions, buildFinalPageFromVersions(page.versions));
}


// & Remove several entries from the list at once. Their versions stay available for comparison. This returns how many were removed
function removeEntries(keysToRemove) {
    const currentKey = pageKey(getSelectedPage());
    const oldIndex = editorState.selectedPageIndex;
    const remainingCount = editorState.pages.filter(page => !keysToRemove.has(pageKey(page))).length;

    if (remainingCount === 0) {
        announceStatus("Can't remove every page in the list. One page must stay in the list.");
        return 0;
    }

    editorState.hasUnsavedChanges = true;
    keysToRemove.forEach(key => {
        editorState.removedPageKeys.add(key);
        editorState.checkedPageKeys.delete(key);
    });
    editorState.removalSteps.push([...keysToRemove]);
    editorState.lastCheckedIndex = null;
    editorState.pages = buildPageList();

    // Stay on the same entry if it's still there; otherwise the one now in its place
    const currentIndex = editorState.pages.findIndex(page => pageKey(page) === currentKey);
    selectPage(currentIndex >= 0 ? currentIndex : Math.min(oldIndex, editorState.pages.length - 1));
    return keysToRemove.size;
}


// & Remove the selected entry from the list
function removeSelectedPage() {
    const page = getSelectedPage();
    if (removeEntries(new Set([pageKey(page)]))) {
        announceStatus(`${pageLabel(page)} removed from the list and will not be exported. Its transmissions are still available to compare.`);
    }
}


// & Remove every ticked entry
function removeCheckedPages() {
    const removedCount = removeEntries(new Set(editorState.checkedPageKeys));
    if (removedCount) announceStatus(`Removed ${removedCount} checked page(s) from the list.`);
}


// & Check if 2 copies of a row agree
// * Characters that failed the parity check in either copy are ignored because a bit error always breaks parity. Every other character must match
function rowsAgree(firstRow, secondRow, firstBadColumns = [], secondBadColumns = []) {
    for (let column = 0; column < COLUMN_COUNT; column++) {
        if (firstBadColumns.includes(column) || secondBadColumns.includes(column)) continue;
        if ((firstRow[column] & SEVEN_BIT_MASK) !== (secondRow[column] & SEVEN_BIT_MASK)) return false;
    }
    return true;
}


// & Check if 2 transmissions look like the same subpage
// * Every row that both received (rows 1–24; row 0 carries the clock and other headers) must agree and at least one of those rows must have visible text
function looksLikeSameSubpage(firstVersion, secondVersion) {
    let agreeingTextRows = 0;
    for (let rowNumber = 1; rowNumber < ROW_COUNT; rowNumber++) {
        const firstRow = firstVersion.rows[rowNumber];
        const secondRow = secondVersion.rows[rowNumber];

        // If missing in one page copy, there's no evidence either way
        if (!firstRow || !secondRow) continue;

        const firstBad = firstVersion.parityErrors?.[rowNumber] ?? [];
        const secondBad = secondVersion.parityErrors?.[rowNumber] ?? [];
        if (!rowsAgree(firstRow, secondRow, firstBad, secondBad)) return false;
        if (visibleCharacterCount(firstRow) > 0) agreeingTextRows++;
    }
    return agreeingTextRows > 0;
}


// & Put back the pages taken out by the most recent removal (click again to go further back)
function restoreLastRemoval() {
    const lastStep = editorState.removalSteps.pop();
    if (!lastStep) {
        announceStatus("No removed pages to restore.");
        return;
    }
    lastStep.forEach(key => editorState.removedPageKeys.delete(key));
    editorState.hasUnsavedChanges = true;
    editorState.pages = buildPageList();

    // Show the first page that came back
    const restoredIndex = editorState.pages.findIndex(page => lastStep.includes(pageKey(page)));
    selectPage(Math.max(0, restoredIndex));

    const stepsLeft = editorState.removalSteps.length;
    announceStatus(`Restored ${lastStep.length} page(s) from the last removal.`
        + (stepsLeft ? ` ${stepsLeft} earlier removal(s) can still be restored.` : ""));
}


// & Put every removed entry back in the list
function restoreAllRemovedPages() {
    const restoredCount = editorState.removedPageKeys.size;
    if (restoredCount === 0) {
        announceStatus("No removed pages to restore.");
        return;
    }
    const currentKey = pageKey(getSelectedPage());
    editorState.removedPageKeys.clear();
    editorState.removalSteps = [];
    editorState.hasUnsavedChanges = true;
    editorState.pages = buildPageList();
    selectPage(Math.max(0, editorState.pages.findIndex(page => pageKey(page) === currentKey)));
    announceStatus(`Restored all ${restoredCount} removed page(s).`);
}


// & Compare two transmissions character by character over rows 1–24 that both received (row 0 has the clock), skipping characters that failed the parity check and places where both are spaces
// * This returns how many characters were compared and how many of them differ
function compareTransmissions(firstVersion, secondVersion) {
    let compared = 0;
    let different = 0;
    for (let rowNumber = 1; rowNumber < ROW_COUNT; rowNumber++) {
        const firstRow = firstVersion.rows[rowNumber];
        const secondRow = secondVersion.rows[rowNumber];
        if (!firstRow || !secondRow) continue;

        const firstBad = firstVersion.parityErrors?.[rowNumber] ?? [];
        const secondBad = secondVersion.parityErrors?.[rowNumber] ?? [];
        for (let column = 0; column < COLUMN_COUNT; column++) {
            if (firstBad.includes(column) || secondBad.includes(column)) continue;
            const firstByte = firstRow[column] & SEVEN_BIT_MASK;
            const secondByte = secondRow[column] & SEVEN_BIT_MASK;
            if (firstByte === SPACE && secondByte === SPACE) continue;
            compared++;
            if (firstByte !== secondByte) different++;
        }
    }
    return { compared, different };
}

// & The share of compared characters that differ (0 = identical, 1 = nothing alike), or null if the two transmissions have too little in common to judge (e.g., they received different rows)
const MIN_CHARACTERS_TO_COMPARE = 20;
function differenceRate(firstVersion, secondVersion) {
    const { compared, different } = compareTransmissions(firstVersion, secondVersion);
    return compared >= MIN_CHARACTERS_TO_COMPARE ? different / compared : null;
}


// Limits for sorting transmissions into subpages
// ^ For longer captures, the rest join the nearest subpage afterwards
const MAX_VERSIONS_TO_CLUSTER = 150;

// ^ Two transmissions that agree become a subpage. A page that matches nothing is usually a scrambled page
const MIN_SUBPAGE_SIZE = 2;

// ^ Never merge groups that differ by more than this amount, regarless of how noisy the data is
const MAX_MERGE_DIFFERENCE = 0.45;

// ^ Once voted, real subpages differ by more thatn this (noise levels under 0.2)
const DIFFERENT_SUBPAGE_LIMIT = 0.25;

// ^ Two groups showing the same counter (both "3/5") are one subpage split up by noise, unless their text is wholly different (the page was rewritten during the capture)
const SAME_COUNTER_MERGE_LIMIT = 0.5;

// ^ Even on a clean capture, two copies of one page can differ by a stray character
// * Never merge less leniently than this or those copies stay apart and get filed under a different page
const MIN_MERGE_DIFFERENCE = 0.02;

// ^ A transmission that matches no subpage starts its own (Keyfax sends each subpage only about once a minute, so many are seen once or twice).
// * Unless the page's biggest subpage was seen at least 4 times as often: then it's a stray, such as another page with a damaged page number
const RARE_LEFTOVER_SHARE = 0.25;


// & Check if the page counters on subpages are different; if they do, these are not the same subpage
// * Counters with different totals (e.g. "4/4" and "1/2") don't count because that means one of them is damaged
function countersDiffer(firstRows, secondRows) {
    const firstCounter = readSubpageCounter(firstRows);
    const secondCounter = readSubpageCounter(secondRows);
    return Boolean(firstCounter && secondCounter
        && firstCounter.total === secondCounter.total && firstCounter.number !== secondCounter.number);
}

// & True if both pages show the same counter (e.g. both "3/5")
function countersMatch(firstRows, secondRows) {
    const firstCounter = readSubpageCounter(firstRows);
    const secondCounter = readSubpageCounter(secondRows);
    return Boolean(firstCounter && secondCounter
        && firstCounter.total === secondCounter.total && firstCounter.number === secondCounter.number);
}

// ^ Splitting a subpage whose copies show different counters
// * Each counter must be on at least this many copies, and at least this share of the copies with that counter total, so a damaged digit can't start a subpage of its own
const COUNTER_SPLIT_MIN_COPIES = 3;
const COUNTER_SPLIT_MIN_SHARE = 0.2;

// & Split a subpage whose copies consistently show two or more different counters (e.g. 17 copies saying "4/6" and 17 saying "5/6") into one subpage per counter
// * Copies without a readable counter join the new subpage they're closest to
function splitByCounter(group) {
    if (group.length < COUNTER_SPLIT_MIN_COPIES * 2) return [group];
    const counters = group.map(version => readSubpageCounter(version.rows));

    // The total most copies agree on
    const totalVotes = new Map();
    counters.forEach(counter => { if (counter) totalVotes.set(counter.total, (totalVotes.get(counter.total) ?? 0) + 1); });
    const [total, withTotal] = [...totalVotes].sort((first, second) => second[1] - first[1])[0] ?? [];
    if (!total) return [group];

    const copiesByNumber = new Map();
    group.forEach((version, index) => {
        if (counters[index]?.total !== total) return;
        const number = counters[index].number;
        if (!copiesByNumber.has(number)) copiesByNumber.set(number, []);
        copiesByNumber.get(number).push(version);
    });
    const kept = [...copiesByNumber.values()]
        .filter(copies => copies.length >= COUNTER_SPLIT_MIN_COPIES && copies.length >= withTotal * COUNTER_SPLIT_MIN_SHARE);
    if (kept.length < 2) return [group];

    // The rest (no counter, or one seen too rarely) join the closest of the new subpages
    const keptSet = new Set(kept.flat());
    const votedPages = kept.map(copies => ({ rows: buildFinalPageFromVersions(copies) }));
    for (const version of group) {
        if (keptSet.has(version)) continue;
        let closestIndex = 0;
        let closestDifference = Infinity;
        votedPages.forEach((votedPage, index) => {
            const difference = differenceRate(votedPage, version);
            if (difference !== null && difference < closestDifference) {
                closestDifference = difference;
                closestIndex = index;
            }
        });
        if (closestDifference === Infinity) nearestInBroadcastOrder(kept, version).push(version);
        else kept[closestIndex].push(version);
    }
    return kept;
}

// ^ Splitting a subpage whose copies show different titles
// * A title is one of the first rows, read as text. Columns of a changing time stamp ("0941", "1007") are left out, as are differences
// * from reception damage, but two different digits in the same place ("PAGE 1", "PAGE 2") always mean different titles
const TITLE_ROWS = [1, 2, 3];
const TITLE_MIN_LETTERS = 8;            // a row needs this many letters in most copies to count as a title
const TITLE_DAMAGE_SHARE = 0.3;         // titles that differ in no more than this share of their characters, scattered, are the same, damaged
const TITLE_DIFFERENT_RUN = 4;          // titles that differ in this many characters in a row are different (damage can hit 3 in a row:
// KOIN 1990-03-06 P132 "BASiNTBALS:" for "BASKETBALL:")
const DIGIT_DIFFERENCE = Number.MAX_VALUE;   // titleDistance for titles that differ in a lone digit ("PAGE 1", "PAGE 2"); other clear differences are Infinity
const TITLE_SPLIT_MIN_COPIES = 3;       // a title must be on at least this many copies to make a subpage of its own (fewer copies with a
// different title are more likely damaged, and join the closest one, unless a digit differs)
const TITLE_SPLIT_MIN_SHARE = 0.1;      // and this share of the subpage's copies (damage repeated on a few of hundreds of copies isn't a title)
const TIME_STAMP_MIN_VALUES = 3;        // a digit column with at least this many different values is part of a changing number
// * Only mostly blank pages are split this way: on a full page, a different title row usually comes with different text anyway, and
// * splitting on it alone split full pages over small differences (1983 P307, an ad redrawn one column over)
const TITLE_SPLIT_MAX_TEXT_ROWS = 10;   // rows (after the title rows) with text on the subpage's voted page
const TITLE_ROW_MIN_TEXT = 4;           // letters or digits a row needs to count as having text

let nextTitleSplit = 1;

// & True if a row shows something: text or block graphics (a page of graphics, like a color test page, isn't blank)
const hasRowContent = rowBytes => Boolean(rowBytes)
    && rowBytes.filter(byteValue => (byteValue & SEVEN_BIT_MASK) > SPACE).length >= TITLE_ROW_MIN_TEXT;

// & A row as text. Block graphics are left out (as spaces): their bytes read as letters and digits, but they're pictures, not titles
function rowText(rowBytes) {
    if (!rowBytes) return null;
    let isGraphics = false;
    return rowBytes.map(byteValue => {
        const value = byteValue & SEVEN_BIT_MASK;
        if (isAlphaColorCode(value)) isGraphics = false;
        else if (isMosaicColorCode(value)) isGraphics = true;
        return value < FIRST_PRINTABLE_BYTE || isGraphics ? " " : String.fromCharCode(value);
    }).join("");
}
const isDigit = character => character >= "0" && character <= "9";

// & True if a row reads like a title: nearly all of its characters are letters, digits, spaces and ordinary punctuation. The bytes of a
// & data page (1987-10-28 P312) or a badly damaged row are scattered across every symbol, and aren't used as titles
const TITLE_TEXT_SHARE = 0.85;
const TITLE_MAX_WORD = 12;
function looksLikeTitle(text) {
    const characters = text.replace(/ /g, "");
    if (!characters) return false;
    if ((characters.match(/[A-Za-z0-9.,:;'&\/()\-]/g) ?? []).length / characters.length < TITLE_TEXT_SHARE) return false;

    // Words: at least two runs of two or more letters, apart. A run of the alphabet (a character test page, 1987-10-28 P312 and
    // P360, whose rows shift along by a letter every transmission) isn't a title
    // Most of the letters must be in words of a normal length (the longest Reuters title word is "CONSOLIDATED", 12 letters)
    const words = text.match(/[A-Za-z]+/g) ?? [];
    const letters = words.join("").length;
    const inWords = words.filter(word => word.length >= 2 && word.length <= TITLE_MAX_WORD).join("").length;
    return words.filter(word => word.length >= 2 && word.length <= TITLE_MAX_WORD).length >= 2 && inWords >= letters * TITLE_TEXT_SHARE;
}

// & Columns of a title row to compare: those holding a changing number (a time stamp), and the digits next to them, are left out
function titleColumns(texts) {
    const digitShare = column => texts.filter(text => isDigit(text[column])).length / texts.length;
    const values = column => new Set(texts.map(text => text[column]).filter(isDigit)).size;
    const skipped = new Set();
    for (let column = 0; column < COLUMN_COUNT; column++) {
        if (digitShare(column) < 0.5 || values(column) < TIME_STAMP_MIN_VALUES || skipped.has(column)) continue;
        for (let left = column; left >= 0 && digitShare(left) >= 0.5; left--) skipped.add(left);
        for (let right = column; right < COLUMN_COUNT && digitShare(right) >= 0.5; right++) skipped.add(right);
    }
    return [...Array(COLUMN_COUNT).keys()].filter(column => !skipped.has(column));
}

// & How far apart two titles are: Infinity if a lone digit differs ("PAGE 1" and "PAGE 2"), otherwise the share of characters that differ
// * Only columns where both titles have a character count: a blank in either is as likely to be a lost part of the row (columns 32-39
// * come separately) as a real difference. Column 0 is left out too, as on some captures it holds filler (magazine 4's 0x55)
function titleDistance(first, second, columns) {
    const isLoneDigit = (text, column) => isDigit(text[column]) && !isDigit(text[column - 1] ?? " ") && !isDigit(text[column + 1] ?? " ")
        && !/[A-Za-z]/.test(text[column - 1] ?? " ") && !/[A-Za-z]/.test(text[column + 1] ?? " ");
    let differences = 0;
    let characters = 0;
    let run = 0;
    let previousColumn = -2;
    for (const column of columns) {
        if (column === 0) continue;
        const firstCharacter = first[column];
        const secondCharacter = second[column];
        if (firstCharacter === " " || secondCharacter === " ") continue;
        characters++;
        if (firstCharacter === secondCharacter) {
            run = 0;
            continue;
        }
        if (isLoneDigit(first, column) && isLoneDigit(second, column)) return DIGIT_DIFFERENCE;

        // Reception damage hits a character here and there; a different word differs in several characters in a row ("NYSE-A", "AMEX-B")
        run = column === previousColumn + 1 && run ? run + 1 : 1;
        previousColumn = column;
        if (run >= TITLE_DIFFERENT_RUN) return Infinity;
        differences++;
    }
    return characters ? differences / characters : 0;
}

// & Split a subpage whose copies consistently show two or more different titles into one subpage per title
// * Copies whose title is too damaged to place join the subpage with the closest title
function splitByTitle(group) {
    if (group.length < TITLE_SPLIT_MIN_COPIES * 2) return [group];
    const votedRows = buildFinalPageFromVersions(group);
    const textRows = votedRows.slice(TITLE_ROWS.at(-1) + 1, SPORTSCREEN_LAST_ROW + 1)
        .filter(hasRowContent).length;
    if (textRows > TITLE_SPLIT_MAX_TEXT_ROWS) return [group];

    for (const rowNumber of TITLE_ROWS) {
        const allTexts = group.map(version => rowText(version.rows[rowNumber]));
        const present = allTexts.filter(Boolean);
        const lettered = present.filter(text => (text.match(/[A-Za-z]/g) ?? []).length >= TITLE_MIN_LETTERS && looksLikeTitle(text));
        if (lettered.length < TITLE_SPLIT_MIN_COPIES * 2) continue;   // copies whose title row is missing or blank go by their page
        const columns = titleColumns(present);

        // Titles with too few letters left once the time stamp is set aside (damaged, or only the time came through) aren't used to
        // tell pages apart; those copies go with the page they're closest to
        const letters = text => columns.filter(column => /[A-Za-z]/.test(text[column])).length;
        const texts = allTexts.map(text => text && letters(text) >= TITLE_MIN_LETTERS && looksLikeTitle(text) ? text : null);

        // Group the titles, most common first, each joining the first group it matches
        const counts = new Map();
        texts.filter(Boolean).forEach(text => counts.set(text, (counts.get(text) ?? 0) + 1));
        const clusters = [];
        [...counts].sort((first, second) => second[1] - first[1]).forEach(([text, count]) => {
            const cluster = clusters.find(candidate => titleDistance(candidate.title, text, columns) <= TITLE_DAMAGE_SHARE);
            if (cluster) cluster.count += count;
            else clusters.push({ title: text, count });
        });
        // A title seen on a small share of copies still counts when it's clearly a different one (a different word, not scattered damage)
        let kept = [];
        clusters.forEach(cluster => {
            if (cluster.count < TITLE_SPLIT_MIN_COPIES) return;
            const isClearlyDifferent = kept.every(other => titleDistance(other.title, cluster.title, columns) >= DIGIT_DIFFERENCE
                || titleDistance(other.title, cluster.title, columns) === Infinity);
            if (cluster.count >= group.length * TITLE_SPLIT_MIN_SHARE || isClearlyDifferent) kept.push(cluster);
        });
        if (kept.length < 2) continue;

        // A single copy whose title differs from every other only in a digit ("PAGE 2" among "PAGE 1") is a page of its own too.
        // (Single copies with any clearly different title were tried too: on data pages, where every copy reads differently, that made
        // a subpage of nearly every copy)
        kept = kept.concat(clusters.filter(cluster => cluster.count < TITLE_SPLIT_MIN_COPIES
            && kept.every(other => titleDistance(other.title, cluster.title, columns) === DIGIT_DIFFERENCE)));

        // Each copy goes with its title's group, or the closest one; a copy without the row goes with the closest page
        const parts = kept.map(() => []);
        const unplaced = [];
        group.forEach((version, index) => {
            const text = texts[index];
            if (!text) {
                unplaced.push(version);
                return;
            }
            let best = 0;
            let bestDistance = Infinity;
            kept.forEach((cluster, clusterIndex) => {
                const distance = titleDistance(cluster.title, text, columns);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    best = clusterIndex;
                }
            });
            if (bestDistance === Infinity) unplaced.push(version);
            else parts[best].push(version);
        });
        const votedParts = parts.map(part => ({ rows: buildFinalPageFromVersions(part) }));
        unplaced.forEach(version => {
            let best = 0;
            let bestDifference = Infinity;
            votedParts.forEach((votedPart, index) => {
                const difference = differenceRate(votedPart, version);
                if (difference !== null && difference < bestDifference) {
                    bestDifference = difference;
                    best = index;
                }
            });
            parts[best].push(version);
        });

        // Remembered, so the merge that follows doesn't put them back together
        const split = nextTitleSplit++;
        parts.forEach((part, index) => { part.titleSplit = { split, index }; });
        return parts;
    }
    return [group];
}

// & True if two subpages came from one subpage split by title, so they're never merged back together
// * (Two broader versions were tried and dropped: keeping apart any mostly blank subpages whose titles differ split data pages and
// * pages with many lost rows over a line of noise, 1987-10-28 P312 into about 90 entries; putting together mostly blank subpages
// * whose titles match merged 46 different 1983 P410 stories that share only the "UPI CABLE NEWS SERVICE" masthead)
const titlesDiffer = (first, second) => Boolean(first.titleSplit && second.titleSplit
    && first.titleSplit.split === second.titleSplit.split && first.titleSplit.index !== second.titleSplit.index);

// True if a transmission received at least one display row (rows 1–24), not just a header
const hasDisplayRows = version => version.rows.slice(1).some(Boolean);

// & The subpage holding the transmission sent closest in time to this one
function nearestInBroadcastOrder(subpages, version) {
    let nearest = subpages[0];
    let nearestGap = Infinity;
    for (const group of subpages) {
        for (const other of group) {
            const gap = Math.abs((other.transmissionNumber ?? 0) - (version.transmissionNumber ?? 0));
            if (gap < nearestGap && hasDisplayRows(other)) {
                nearestGap = gap;
                nearest = group;
            }
        }
    }
    return nearest;
}


// ! Blended copies
/*
* On some badly damaged captures, most copies of a rotating page are a character-by-character mix of its subpages
* (e.g. "The Bradys" and "Falcon Crest" read as "Fhe Bn drs"). Those copies sit halfway between the subpages, so the usual grouping can't find the dividing line and blends everything into one.
* So instead:
*   1. Find the characters where the subpages differ: places where a second value turns up again and again (random damage rarely repeats)
*   2. Start each subpage from the copy least like the others (a blend of two subpages is only about half different from each)
*   3. Every copy joins the subpage it's closest to. A copy that takes a good share from two subpages is marked as blended,
*      each subpage is rebuilt from its clean copies only, and this repeats until it settles. Blended copies don't vote while clean copies of that row exist
* This only takes over on badly damaged pages, so other captures are sorted as before
*/
const BLEND_MIN_VERSIONS = 6;
const BLEND_SECOND_VALUE_SHARE = 0.15;  // A place where the second most common character is at least this share of the copies
const BLEND_MIN_PLACES = 20;            // Need at least this many such places to judge
const BLEND_MIN_COMPARED = 10;
const BLEND_NEW_SUBPAGE_DIFFERENCE = 0.65;  // A copy differing from every subpage found so far on this share of those places is another subpage (a blend of two differs from each by about half)
const BLEND_MAX_SUBPAGES = 8;
const BLEND_ROUNDS = 6;
const BLEND_MIN_MINORITY = 0.2;         // A copy taking at least this share from a second subpage is a blend

// ^ Only take over on pages where each copy's closest match typically differs by at least this much
// * 1990 KOIN P114/P120/P133/P134: 0.25-0.35. 1983 WTBS: usually 0.003 and never more than 0.17, where this would split pages that have no subpages
const BLEND_NOISY_PAGE = 0.2;

// ^ And only where the usual grouping puts most copies in a few big groups: a group of at least BLEND_BIG_GROUP_SHARE of the copies is
// ^ big, and at least BLEND_COPIES_IN_BIG_GROUPS of the copies must be in one (KOIN 1990-03-06 P114, P120, P133, P134: 0.64 to 0.96;
// ^ 1983-04-24 WTBS P410: 0; P473: 0.42)
const BLEND_BIG_GROUP_SHARE = 0.1;
const BLEND_COPIES_IN_BIG_GROUPS = 0.6;

function findSubpagesInBlendedCopies(versions, noiseLevel) {
    if (versions.length < BLEND_MIN_VERSIONS || noiseLevel < BLEND_NOISY_PAGE) return null;
    const isBad = (version, rowNumber, column) => (version.parityErrors?.[rowNumber] ?? []).includes(column);
    const valueAt = (version, rowNumber, column) => {
        const rowBytes = version.rows[rowNumber];
        return !rowBytes || isBad(version, rowNumber, column) ? -1 : rowBytes[column] & SEVEN_BIT_MASK;
    };

    // 1. Places where the subpages differ
    const places = [];
    for (let rowNumber = 1; rowNumber < ROW_COUNT; rowNumber++) {
        for (let column = 0; column < COLUMN_COUNT; column++) {
            const counts = new Map();
            let seen = 0;
            for (const version of versions) {
                const value = valueAt(version, rowNumber, column);
                if (value < 0) continue;
                counts.set(value, (counts.get(value) ?? 0) + 1);
                seen++;
            }
            const [, second = 0] = [...counts.values()].sort((first, other) => other - first);
            if (seen >= 4 && second >= Math.max(2, seen * BLEND_SECOND_VALUE_SHARE)) places.push([rowNumber, column]);
        }
    }
    if (places.length < BLEND_MIN_PLACES) return null;

    const profiles = versions.map(version => places.map(([rowNumber, column]) => valueAt(version, rowNumber, column)));
    const profileDifference = (first, second) => {
        let compared = 0;
        let different = 0;
        for (let index = 0; index < places.length; index++) {
            if (first[index] < 0 || second[index] < 0) continue;
            compared++;
            if (first[index] !== second[index]) different++;
        }
        return compared >= BLEND_MIN_COMPARED ? different / compared : null;
    };

    // 2. One starting copy per subpage: the copy that has the most text, then repeatedly whichever copy is least like every subpage found so far, while it's unlike them all
    const seenPlaces = profile => profile.filter(value => value >= 0).length;
    const seeds = [profiles.reduce((best, profile, index) => seenPlaces(profile) > seenPlaces(profiles[best]) ? index : best, 0)];
    while (seeds.length < BLEND_MAX_SUBPAGES) {
        let farthest = null;
        profiles.forEach((profile, index) => {
            if (seeds.includes(index)) return;
            const differences = seeds.map(seed => profileDifference(profile, profiles[seed]));
            if (differences.some(difference => difference === null)) return;
            const nearest = Math.min(...differences);
            if (!farthest || nearest > farthest.difference) farthest = { index, difference: nearest };
        });
        if (!farthest || farthest.difference < BLEND_NEW_SUBPAGE_DIFFERENCE) break;
        seeds.push(farthest.index);
    }
    if (seeds.length < 2) return null;

    // The usual character at every place among a set of copies
    const usualProfile = members => places.map((_, index) => {
        const counts = new Map();
        for (const member of members) {
            const value = profiles[member][index];
            if (value >= 0) counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        return counts.size ? [...counts].sort((first, other) => other[1] - first[1])[0][0] : -1;
    });

    // Where the two closest subpages differ, the share of a copy's characters that come from the second one
    const shareFromRunnerUp = (profile, closestProfile, runnerUpProfile) => {
        let fromClosest = 0;
        let fromRunnerUp = 0;
        closestProfile.forEach((value, index) => {
            const other = runnerUpProfile[index];
            if (value < 0 || other < 0 || value === other || profile[index] < 0) return;
            if (profile[index] === value) fromClosest++;
            else if (profile[index] === other) fromRunnerUp++;
        });
        return fromClosest + fromRunnerUp >= BLEND_MIN_COMPARED ? fromRunnerUp / (fromClosest + fromRunnerUp) : 0;
    };

    // 3. Each copy joins the closest subpage, then each subpage is rebuilt from its clean copies only. Repeat until it settles
    let subpageProfiles = seeds.map(seed => profiles[seed]);
    let assignment = [];
    let isBlended = [];
    const settle = () => {
        for (let round = 0; round < BLEND_ROUNDS; round++) {
            assignment = profiles.map(profile => {
                const ranked = subpageProfiles
                    .map((subpageProfile, subpageIndex) => ({ subpageIndex, difference: profileDifference(profile, subpageProfile) }))
                    .filter(entry => entry.difference !== null)
                    .sort((first, second) => first.difference - second.difference);
                return ranked.length ? ranked : null;
            });
            isBlended = assignment.map((ranked, index) => Boolean(ranked && ranked[1]
                && shareFromRunnerUp(profiles[index], subpageProfiles[ranked[0].subpageIndex], subpageProfiles[ranked[1].subpageIndex]) >= BLEND_MIN_MINORITY));
            subpageProfiles = subpageProfiles.map((oldProfile, subpageIndex) => {
                const members = profiles.map((_, index) => index).filter(index => assignment[index]?.[0].subpageIndex === subpageIndex);
                const clean = members.filter(index => !isBlended[index]);
                return clean.length ? usualProfile(clean) : members.length ? usualProfile(members) : oldProfile;
            });
        }
    };

    // A subpage needs at least 2 clean copies and a fair share of the clean copies the biggest one has
    // * Otherwise it started from a badly damaged copy (such as one with rows from another page mixed in). Drop the weakest, let the rest settle again, and repeat
    while (true) {
        settle();
        const cleanCounts = subpageProfiles.map((_, subpageIndex) =>
            assignment.filter((ranked, index) => ranked?.[0].subpageIndex === subpageIndex && !isBlended[index]).length);
        const mostClean = Math.max(...cleanCounts);
        const weakest = cleanCounts.indexOf(Math.min(...cleanCounts));
        if (cleanCounts[weakest] >= Math.max(MIN_SUBPAGE_SIZE, mostClean * RARE_LEFTOVER_SHARE)) break;
        subpageProfiles.splice(weakest, 1);
        if (subpageProfiles.length < 2) return null;
    }

    const subpages = subpageProfiles.map(() => []);
    const blends = new Set();
    const unplaced = [];
    versions.forEach((version, index) => {
        const ranked = assignment[index];
        if (!ranked) { unplaced.push(version); return; }
        if (isBlended[index]) blends.add(version);
        subpages[ranked[0].subpageIndex].push(version);
    });

    versions.forEach(version => { version.isBlend = blends.has(version); });
    const result = subpages.filter(group => group.length > 0);
    unplaced.forEach(version => nearestInBroadcastOrder(result, version).push(version));
    return result;
}

// & How damaged a page's copies are: how much each differs from its closest match, typically (a quick check over the first 40)
function pageNoiseLevel(versions) {
    const sample = versions.slice(0, MAX_VERSIONS_TO_MATCH);
    const closest = sample.map((version, index) => Math.min(...sample
        .map((other, otherIndex) => otherIndex === index ? null : differenceRate(version, other))
        .filter(value => value !== null))).filter(Number.isFinite).sort((first, second) => first - second);
    return closest.length ? closest[Math.floor(closest.length / 2)] : 0;
}

// & Sort a page's transmissions into subpages by how alike they are
/*
* Every transmission starts on its own. The two most alike groups keep merging until what's left differs by more than the capture's noise,
* Copies of one subpage differ only by errors, while different subpages differ in their actual text content.
*/
function groupVersionsBySubpage(versions) {
    versions.forEach(version => { version.isBlend = false; });
    const count = Math.min(versions.length, MAX_VERSIONS_TO_CLUSTER);
    if (count < 2) return [versions];


    // How different every pair is
    const differences = Array.from({ length: count }, () => Array(count).fill(null));
    for (let first = 0; first < count; first++) {
        for (let second = first + 1; second < count; second++) {
            differences[first][second] = differences[second][first] = differenceRate(versions[first], versions[second]);
        }
    }

    // The capture's noise level (how far each transmission is from its closest match (median over all pages))
    const closestDifferences = differences
        .map(row => Math.min(...row.filter(value => value !== null)))
        .filter(Number.isFinite)
        .sort((first, second) => first - second);
    if (closestDifferences.length === 0) return [versions];
    const noiseLevel = closestDifferences[Math.floor(closestDifferences.length / 2)];

    // Badly damaged pages, where copies mix subpages together (used or not once the usual grouping is done, below)
    const fromBlends = findSubpagesInBlendedCopies(versions, noiseLevel);

    // Merge anything within a couple of times the noise level (a clean capture merges only exact matches)
    const mergeLimit = Math.min(MAX_MERGE_DIFFERENCE, Math.max(MIN_MERGE_DIFFERENCE, noiseLevel * 2.5 + 0.002));

    // The average difference between two groups over the pairs that could be compared
    const groupDifference = (firstGroup, secondGroup) => {
        let total = 0;
        let pairs = 0;
        for (const first of firstGroup) {
            for (const second of secondGroup) {
                if (differences[first][second] === null) continue;
                total += differences[first][second];
                pairs++;
            }
        }
        return pairs ? total / pairs : null;
    };

    // Keep merging the two most alike groups
    let groups = Array.from({ length: count }, (_, index) => [index]);
    while (groups.length > 1) {
        let best = null;
        for (let first = 0; first < groups.length; first++) {
            for (let second = first + 1; second < groups.length; second++) {
                const difference = groupDifference(groups[first], groups[second]);
                if (difference !== null && (!best || difference < best.difference)) best = { first, second, difference };
            }
        }
        if (!best || best.difference > mergeLimit) break;
        groups[best.first] = groups[best.first].concat(groups[best.second]);
        groups.splice(best.second, 1);
    }

    // Small leftover groups (such as damaged copies or rows from another page mixed in) join the nearest real subpage. Transmissions beyond the clustering limit do the same
    let subpages = groups.map(group => group.map(index => versions[index]));
    const leftovers = versions.slice(count);
    if (count >= MIN_SUBPAGE_SIZE * 2) {
        const large = subpages.filter(group => group.length >= MIN_SUBPAGE_SIZE);
        if (large.length > 0) {
            subpages.filter(group => group.length < MIN_SUBPAGE_SIZE).forEach(group => leftovers.push(...group));
            subpages = large;
        }
    }
    if (leftovers.length > 0) {
        const votedPages = subpages.map(group => ({ rows: buildFinalPageFromVersions(group) }));
        const largestSize = Math.max(...subpages.map(group => group.length));
        const leftoverSubpages = new Set();
        const withoutText = [];
        for (const version of leftovers) {
            let closestIndex = -1;
            let closestDifference = Infinity;
            let comparable = false;
            votedPages.forEach((votedPage, groupIndex) => {
                const difference = differenceRate(votedPage, version);
                if (difference === null) return;
                comparable = true;

                // Pages with different counts (e.g. "1/3" and "2/3") cannot be joined together
                if (countersDiffer(votedPage.rows, version.rows)) return;
                if (difference < closestDifference) {
                    closestDifference = difference;
                    closestIndex = groupIndex;
                }
            });

            // A damaged copy joins the subpage it's closest to
            // * One whose counter matches none of them is a page seen only once, so it keeps its own entry
            // * One with nothing to compare (such as a header with no rows) goes with the transmission next to it in broadcast order
            // * One that matches no subpage at all is a subpage seen only once or twice (Keyfax sends each one about once a minute), so it starts its own
            if (closestIndex >= 0 && closestDifference <= MAX_MERGE_DIFFERENCE) subpages[closestIndex].push(version);
            else if (comparable) {
                const group = [version];
                subpages.push(group);
                votedPages.push({ rows: version.rows });   // later leftovers can join it
                leftoverSubpages.add(group);
            }
            else withoutText.push(version);
        }
        withoutText.forEach(version => nearestInBroadcastOrder(subpages, version).push(version));

        // New subpages seen far less often than the biggest one are strays, so each of their transmissions joins the closest of the original subpages after all
        for (const group of leftoverSubpages) {
            if (group.length >= largestSize * RARE_LEFTOVER_SHARE) continue;
            const groupIndex = subpages.indexOf(group);
            subpages.splice(groupIndex, 1);
            votedPages.splice(groupIndex, 1);

            for (const version of group) {
                let closestIndex = 0;
                let closestDifference = Infinity;
                votedPages.forEach((votedPage, index) => {
                    if (leftoverSubpages.has(subpages[index])) return;
                    const difference = differenceRate(votedPage, version);
                    if (difference !== null && difference < closestDifference) {
                        closestDifference = difference;
                        closestIndex = index;
                    }
                });
                subpages[closestIndex].push(version);
            }
        }
    }

    // Subpages that differ only by their counter and a word or two (1982 WTBS Keyfax P857: 4/6 and 5/6 are one quiz, "50 seconds" then "25 seconds") come out of the clustering as one
    subpages = subpages.flatMap(splitByCounter);

    // Pages that are mostly blank and differ only by their title come out of the clustering as one too
    // (1983-07-15 Keyfax P473: Reuters' NYSE and AMEX "Most Actives" and "Largest Pct Change" pages)
    subpages = subpages.flatMap(splitByTitle);

    // Subpages must actually have different text content.
    // * Noise, missing rows, or a lost last 8 columns can split one page into several groups that read the same once each is voted, so merge any that do
    const votedSubpages = subpages.map(group => ({ rows: buildFinalPageFromVersions(group) }));
    while (subpages.length > 1) {
        let closest = null;
        for (let first = 0; first < subpages.length; first++) {
            for (let second = first + 1; second < subpages.length; second++) {
                // * Groups with no rows in common (partial transmissions, as on P287) can't disagree, so they count as the same
                let difference = countersDiffer(votedSubpages[first].rows, votedSubpages[second].rows) || titlesDiffer(subpages[first], subpages[second])
                    ? 1
                    : differenceRate(votedSubpages[first], votedSubpages[second]) ?? 0;
                if (difference < SAME_COUNTER_MERGE_LIMIT && countersMatch(votedSubpages[first].rows, votedSubpages[second].rows)) difference = 0;
                if (!closest || difference < closest.difference) closest = { first, second, difference };
            }
        }
        if (closest.difference >= DIFFERENT_SUBPAGE_LIMIT) break;
        const merged = subpages[closest.first].concat(subpages[closest.second]);
        merged.titleSplit = subpages[closest.first].titleSplit ?? subpages[closest.second].titleSplit;   // still kept apart from its split's other parts
        subpages[closest.first] = merged;
        subpages.splice(closest.second, 1);
        votedSubpages[closest.first] = { rows: buildFinalPageFromVersions(subpages[closest.first]) };
        votedSubpages.splice(closest.second, 1);
    }

    // The merge can put a page split off by title together with copies of another title that couldn't be told apart before
    // (their titles were too damaged to read on their own), so split once more
    subpages = subpages.flatMap(splitByTitle);

    // Blended copies come from a page with a few subpages, each sent many times, so the usual grouping finds a few big groups (plus
    // scraps). A page with many stories each sent only a few times (1983-04-24 WTBS P410, 119 copies of about 40 UPI stories) is noisy
    // in the same way but isn't blended, and the blend search, which finds at most a handful of subpages, would lump its stories
    // together. So the blend search's answer is only used when most copies are in big groups
    if (fromBlends) {
        const inBigGroups = subpages.filter(group => group.length >= versions.length * BLEND_BIG_GROUP_SHARE)
            .reduce((total, group) => total + group.length, 0);
        if (inBigGroups >= versions.length * BLEND_COPIES_IN_BIG_GROUPS) subpages = fromBlends;
    }

    // First-seen subpage first, and each subpage's transmissions in the order they were received
    return subpages
        .map(group => group.sort((first, second) => first.transmissionNumber - second.transmissionNumber))
        .sort((first, second) => first[0].transmissionNumber - second[0].transmissionNumber);
}


/*
* Two sets of transmissions are the same page if their close matches differ by no more than this
* A subcode seen only once or twice with a value real rotating pages don't use (such as 0701 or 3001), is a damaged header, so it joins the nearest page more readily
*/
const SAME_PAGE_LIMIT = 0.3;
const SAME_PAGE_LIMIT_FOR_DAMAGED_SUBCODES = 0.55;
const RARE_SUBCODE_VERSIONS = 2;
const RARE_SUBCODE_SHARE = 0.15;
const HIGHEST_USUAL_SUBCODE = 0x00ff;

// Two different subcodes that both look like real ones (0001-00FF), and were each sent a fair share of the time, are separate subpages unless their text is almost identical
// * Pages that look alike, such as the scrambled sports pages, would otherwise be merged
// * A real-looking subcode seen far less often than the page's main one is still a damaged header
const SAME_PAGE_LIMIT_FOR_USUAL_SUBCODES = 0.05;
// ^ On any page sent as 0000, another subcode seen at most this share as often is a damaged header, even on a clean capture
// * (1987-10-28 TBS P499: 314 copies as 0000, 2 each as 0001 and 0002, which stopped its ~150 screens being split into subpages)
const STRAY_SUBCODE_SHARE_ON_CLEAN_PAGE = 0.05;
const RARE_USUAL_SUBCODE_SHARE = 0.2;   // seen at most this share as often as the page's most-sent subcode
const isUsualSubcode = page => parseInt(page.subcode, 16) <= HIGHEST_USUAL_SUBCODE;

// & How different two sets of transmissions can be and still count as the same page
function samePageLimit(page, realPage, mostSent) {
    if (looksDamaged(page)) return SAME_PAGE_LIMIT_FOR_DAMAGED_SUBCODES;
    const isRare = page.versions.length <= mostSent * RARE_USUAL_SUBCODE_SHARE;
    if (!isRare && isUsualSubcode(page) && isUsualSubcode(realPage) && page.subcode !== realPage.subcode) return SAME_PAGE_LIMIT_FOR_USUAL_SUBCODES;
    return SAME_PAGE_LIMIT;
}
const looksDamaged = page =>
    page.versions.length <= RARE_SUBCODE_VERSIONS && parseInt(page.subcode, 16) > HIGHEST_USUAL_SUBCODE;

// Match 40 versions per set to keep long captures quick
const MAX_VERSIONS_TO_MATCH = 40;

// & How different the voted pages of two sets of transmissions are
function votedDifference(firstVersions, secondVersions) {
    return differenceRate(
        { rows: buildFinalPageFromVersions(firstVersions) },
        { rows: buildFinalPageFromVersions(secondVersions) }) ?? 1;
}

// & How alike two sets of transmissions are: the third-closest pair's difference (so one lucky match isn't enough for this case)
function setDifference(firstVersions, secondVersions) {
    const rates = [];
    for (const first of firstVersions.slice(0, MAX_VERSIONS_TO_MATCH)) {
        for (const second of secondVersions.slice(0, MAX_VERSIONS_TO_MATCH)) {
            const rate = differenceRate(first, second);
            if (rate !== null) rates.push(rate);
        }
    }
    if (rates.length === 0) return 1;
    rates.sort((first, second) => first - second);
    return rates[Math.min(2, rates.length - 1)];
}


// & Many services number their subpages on screen: "1/5", "2/5", etc. (such as Electra at the end of row 1).
// * Read it from a voted page, but allow for one damaged separator (e.g. "3W5"). Returns { number, total } object or null

// Do not use row 0 because a date (such as one formatted as 4/13) could be mistaken for a row
// * Electra: end of row 1; WTBS Keyfax: end of row 5. Only the top and bottom rows are checked, since tables in between (such as stock prices ending in "3/8") look just like counters
const COUNTER_ROWS = [1, 2, 3, 24, 23, 22, 4, 5, 6, 21];

// A counter sits at the right-hand end of its row, so text such as a "4/44" score in the middle of a story isn't mistaken for one
const COUNTER_MIN_COLUMN = 28;

function readSubpageCounter(pageRows) {
    for (const rowNumber of COUNTER_ROWS) {
        const rowBytes = pageRows[rowNumber];
        if (!rowBytes) continue;
        const text = String.fromCharCode(...rowBytes.map(byteValue =>
            (byteValue & SEVEN_BIT_MASK) < FIRST_PRINTABLE_BYTE ? SPACE : byteValue & SEVEN_BIT_MASK)).trimEnd();
        const match = text.match(/(?:^|\s)(\d{1,2}) ?\/ ?(\d{1,2})$/) ?? text.match(/(?:^|\s)(\d{1,2})[^\w\s](\d{1,2})$|(?:^|\s)(\d)W(\d)$/);
        if (!match) continue;

        // Must be at the end of the row, either far right or alone on its row
        const start = match.index + match[0].length - match[0].trimStart().length;
        if (start < COUNTER_MIN_COLUMN && text.slice(0, start).trim() !== "") continue;

        const number = Number(match[1] ?? match[3]);
        const total = Number(match[2] ?? match[4]);
        if (number >= 1 && total >= 2 && number <= total) return { number, total };
    }
    return null;
}


// & Put separated subpages in their on-screen order (1/5, 2/5, etc.) when the pages show a counter, otherwise keep the order they first turned up in
// * Each keeps a subpageId (first-seen order) for its key
// & A subpage's counter: from its voted page, or else, on badly damaged pages, the one most of its clean copies show (most copies there lose it, so the vote comes out blank)
function counterForSubpage(versions) {
    const voted = readSubpageCounter(buildFinalPageFromVersions(versions));
    if (voted || !versions.some(version => version.isBlend)) return voted;
    const votes = new Map();
    for (const version of versions) {
        if (version.isBlend) continue;
        const counter = readSubpageCounter(version.rows);
        if (!counter) continue;
        const key = `${counter.number}/${counter.total}`;
        votes.set(key, { counter, count: (votes.get(key)?.count ?? 0) + 1 });
    }
    const [best, runnerUp] = [...votes.values()].sort((first, second) => second.count - first.count);
    return best && best.count >= MIN_COUNTER_VOTES && best.count > (runnerUp?.count ?? 0) ? best.counter : null;
}
const MIN_COUNTER_VOTES = 2;

function orderSubpages(groups) {
    const counters = groups.map(counterForSubpage);

    // The total most of them agree on (a damaged copy, for example, might read 3/6 instead of 3/5)
    const totalVotes = new Map();
    counters.forEach(counter => { if (counter) totalVotes.set(counter.total, (totalVotes.get(counter.total) ?? 0) + 1); });
    const [votedTotal, totalVoteCount] = [...totalVotes].sort((first, second) => second[1] - first[1])[0] ?? [];

    // One subpage's counter alone isn't enough to number the rest (it may be a misread), unless there are only 2 subpages
    const total = totalVoteCount >= Math.min(2, groups.length - 1) ? votedTotal : undefined;

    const numbers = counters.map(counter => (total && counter?.total === total ? counter.number : null));
    // Two cannot both be 3/5, so trust only the one seen most often (the other is usually a copy with rows from its neighbor mixed in)
    const used = new Set();
    groups
        .map((versions, groupIndex) => ({ groupIndex, size: versions.length }))
        .sort((first, second) => second.size - first.size || first.groupIndex - second.groupIndex)
        .forEach(({ groupIndex }) => {
            const number = numbers[groupIndex];
            if (number === null) return;
            if (used.has(number)) numbers[groupIndex] = null;
            else used.add(number);
        });

    // A subpage with no readable counter, such as a title page, takes its number from where it sits in the rotation.
    // * for example, if sent right before 2/7, it is 1/7, and if sent right after 6/7, it is 7/7. Repeat this so a run of several can be worked out
    if (total) {
        const broadcastOrder = groups
            .flatMap((versions, groupIndex) => versions.filter(hasDisplayRows).map(version => ({ groupIndex, at: version.transmissionNumber ?? 0 })))
            .sort((first, second) => first.at - second.at)
            .map(entry => entry.groupIndex)
            .filter((groupIndex, position, order) => position === 0 || order[position - 1] !== groupIndex);   // one entry per run
        // Each round, give out the one number with the most evidence (ties go to the subpage seen most often), so a small, damaged copy can't take a number before the real subpage does
        while (true) {
            let best = null;
            numbers.forEach((number, groupIndex) => {
                if (number !== null) return;
                const votes = new Map();
                broadcastOrder.forEach((entry, position) => {
                    if (entry !== groupIndex) return;
                    const next = numbers[broadcastOrder[position + 1]];
                    const previous = numbers[broadcastOrder[position - 1]];
                    if (next != null) { const guess = next === 1 ? total : next - 1; votes.set(guess, (votes.get(guess) ?? 0) + 1); }
                    if (previous != null) { const guess = previous === total ? 1 : previous + 1; votes.set(guess, (votes.get(guess) ?? 0) + 1); }
                });
                for (const [guess, count] of votes) {
                    if (used.has(guess)) continue;
                    const size = groups[groupIndex].length;
                    if (!best || count > best.count || (count === best.count && size > best.size)) best = { groupIndex, guess, count, size };
                }
            });
            if (!best) break;
            numbers[best.groupIndex] = best.guess;
            used.add(best.guess);
        }
    }

    // If there's still one subpage with an unreadable counter and one number left over, then that's its number
    const unknown = numbers.flatMap((number, groupIndex) => (number === null ? [groupIndex] : []));
    const free = total ? Array.from({ length: total }, (_, index) => index + 1).filter(number => !used.has(number)) : [];
    if (unknown.length === 1 && free.length === 1) numbers[unknown[0]] = free[0];

    // Known numbers first, in order. Any without one follow, numbered after them, in first-seen order
    const highestKnown = Math.max(0, ...numbers.filter(number => number !== null));
    let nextSpare = highestKnown;
    return groups
        .map((versions, groupIndex) => ({ versions, subpageId: groupIndex + 1, number: numbers[groupIndex] }))
        .sort((first, second) => (first.number ?? Infinity) - (second.number ?? Infinity) || first.subpageId - second.subpageId)
        .map(({ versions, subpageId, number }) => ({ versions, subpageId, subpage: number ?? ++nextSpare }));
}

// & Clean up how a capture's transmissions are filed into pages and subpages
function pagesGroupedByNumber(pages) {
    const pagesByNumber = new Map();
    pages.forEach(page => {
        if (!pagesByNumber.has(page.number)) pagesByNumber.set(page.number, []);
        pagesByNumber.get(page.number).push(page);
    });
    return [...pagesByNumber.values()];
}

function sortOutSubpages(pages) {
    return pagesGroupedByNumber(pages).flatMap(sortOutOnePageNumber);
}

// Let the page redraw (e.g. a progress bar) about this often while sorting out subpages, in milliseconds
const SORT_PROGRESS_INTERVAL_MS = 50;

// & Pause briefly so the browser can redraw the page
// * Its own name, so the editor doesn't depend on (or clash with) the decoder script's helper
const pauseForRedraw = () => new Promise(resolve => setTimeout(resolve, 0));

// & The same, a page number at a time, reporting progress (0 to 1) and letting the page redraw in between
// * Each page number counts by its transmissions squared, since comparing them all with each other is what takes the time
async function sortOutSubpagesWithProgress(pages, onProgress) {
    const groups = pagesGroupedByNumber(pages);
    const workFor = group => group.reduce((total, page) => total + page.versions.length, 0) ** 2;
    const totalWork = groups.reduce((total, group) => total + workFor(group), 0) || 1;

    const result = [];
    let doneWork = 0;
    let lastProgressTime = performance.now();
    for (const group of groups) {
        result.push(...sortOutOnePageNumber(group));
        doneWork += workFor(group);
        if (performance.now() - lastProgressTime > SORT_PROGRESS_INTERVAL_MS) {
            onProgress(doneWork / totalWork);
            await pauseForRedraw();
            lastProgressTime = performance.now();
        }
    }
    onProgress(1);
    return result;
}

// & Merge damaged subcodes and separate subpages for all the pages with one page number
function sortOutOnePageNumber(samePagesNumber) {

    // First, merge subcodes with matching text
    const bySize = [...samePagesNumber].sort((first, second) => second.versions.length - first.versions.length);
    const realPages = [];
    for (const page of bySize) {
        const versions = page.versions.map(version => ({ ...version }));
        let closest = null;
        for (const realPage of realPages) {
            const limit = samePageLimit(page, realPage, bySize[0].versions.length);

            // Two real-looking subcodes, each sent often: compare their voted pages
            // * Partial copies that only share a title look identical, which would merge subpages laid out alike (1990 TBS P291-P298)
            const difference = limit === SAME_PAGE_LIMIT_FOR_USUAL_SUBCODES
                ? votedDifference(versions, realPage.versions)
                : setDifference(versions, realPage.versions);
            if (difference > limit) continue;
            if (!closest || difference < closest.difference) closest = { realPage, difference };
        }
        if (closest) closest.realPage.versions.push(...versions);
        else realPages.push({ ...page, versions });
    }
    realPages.sort((first, second) => first.subcode.localeCompare(second.subcode));

    // Put each page's transmissions in broadcast order and number them
    realPages.forEach(page => {
        page.versions.sort((first, second) => (first.receivedAt ?? 0) - (second.receivedAt ?? 0));
        page.versions.forEach((version, versionIndex) => { version.transmissionNumber = versionIndex + 1; });
    });

    // Next, if there is 1 real subcode, separate its subpages by content
    // * Damaged subcodes that were too scrambled to join in step 1 (P134/3700) don't count as a second subcode
    // * Their transmissions are sorted in with the rest and join the nearest subpage
    const mostSent = Math.max(...realPages.map(page => page.versions.length));
    // * On a badly damaged page from a service that doesn't use subcodes (most sent as 0000), any other subcode seen far less often is a damaged header
    const mainPage = realPages.find(page => page.versions.length === mostSent);
    const isNoisyPageWithoutSubcodes = mainPage?.subcode === "0000" && pageNoiseLevel(mainPage.versions) >= BLEND_NOISY_PAGE;
    const isStray = page => looksDamaged(page)
        || (parseInt(page.subcode, 16) > HIGHEST_USUAL_SUBCODE && page.versions.length <= mostSent * RARE_SUBCODE_SHARE)
        || (isNoisyPageWithoutSubcodes && page.subcode !== "0000" && page.versions.length <= mostSent * RARE_USUAL_SUBCODE_SHARE)
        || (mainPage?.subcode === "0000" && page.subcode !== "0000" && page.versions.length <= mostSent * STRAY_SUBCODE_SHARE_ON_CLEAN_PAGE);
    const genuinePages = realPages.filter(page => !isStray(page));
    if (genuinePages.length === 1) {
        const allVersions = realPages
            .flatMap(page => page.versions.map(version => ({ ...version })))
            .sort((first, second) => (first.receivedAt ?? 0) - (second.receivedAt ?? 0));
        allVersions.forEach((version, versionIndex) => { version.transmissionNumber = versionIndex + 1; });

        const groups = groupVersionsBySubpage(allVersions);
        if (groups.length > 1) {
            return orderSubpages(groups).map(({ versions, subpageId, subpage }) =>
                ({ ...genuinePages[0], subpageId, subpage, versions }));
        }
    }
    return realPages;
}


/*
* *** ! Pages sent under many page numbers ! ***
* When a service broke down, its system could send one page (e.g. KOIN 1990-03-15's "SERVICE INTERRUPTION ... TEST PAGE") under
* every page number in a magazine for a few seconds. Each page number then only gets one or two copies of it, which its usual
* copies outvote, so it never shows. Here, such a page is found across page numbers and given its own subpage on each one,
* voted from every copy sent under any number.
*/

// ^ Finding the page: transmissions this close to each other (share of characters that differ) under different page numbers,
// ^ among the next few transmissions in the same magazine, are copies of one page
const SHARED_CORE_DIFFERENCE = 0.2;
const SHARED_NEIGHBORS = 12;

// ^ It counts once it was sent under at least this many page numbers. A few pages laid out alike (stock tables, test pages)
// ^ can look the same; they're ruled out by matching their own page's usual content
const SHARED_MIN_PAGE_NUMBERS = 5;

// ^ A copy differing from its own page's usual content (from outside the time the page was being sent everywhere) by more than this
const SHARED_OWN_PAGE_DIFFERENCE = 0.5;

// ^ Damaged copies sent during that time join it if they're at least this close to it, and closer than to their own page
const SHARED_JOIN_DIFFERENCE = 0.5;

// ^ The page needs at least this many visible characters (the KOIN test page has about 400). Nearly blank pages match anything
const SHARED_MIN_VISIBLE_CHARACTERS = 120;

// & Visible characters on a page's display rows (letters, digits, punctuation and mosaic blocks; not spaces or control codes)
const pageVisibleCharacterCount = rows => rows.slice(1).reduce((total, rowBytes) => total + (rowBytes ? visibleCharacterCount(rowBytes) : 0), 0);

// ^ The voted page keeps at least this share of a typical copy's text
const SHARED_MIN_TEXT_KEPT = 0.6;

// ^ On average, the page is seen at most this many times under each page number
const SHARED_MAX_COPIES_PER_NUMBER = 3;

// ^ Share of the sorting progress bar for the search
const SHARED_SEARCH_SHARE_OF_PROGRESS = 0.3;

// ^ Copies whose header was damaged or missed (from the decoder's "unattributed" list) join it too. While a page goes out under
// ^ every page number in turn (152, 153, 154...), their page number is worked out from the readable headers around them
const SHARED_MAX_SEQUENCE_STEP = 2;

// & A page number's place in a magazine's order, 0-99, for numbers written in decimal (e.g. "153" = 53); null for others (e.g. "1D4")
const sequenceIndex = number => /^[1-8][0-9]{2}$/.test(number) ? Number(number.slice(1)) : null;

// & The page number a copy without a readable header was most likely sent under, or null if it can't be told
// * Uses the nearest readable headers before and after it that are in order (a stray "1D4" from a damaged header is skipped)
// * hasRowsAt(number, at) says whether the header at that packet brought rows of its own
function guessPageNumber(copy, hasRowsAt) {
    let best = null;
    const before = [...(copy.headersBefore ?? [])].reverse();
    before.forEach((previous, previousDistance) => {
        (copy.headersAfter ?? []).forEach((next, nextDistance) => {
            const from = sequenceIndex(previous.number);
            const to = sequenceIndex(next.number);
            if (from === null || to === null || previous.number[0] !== next.number[0]) return;
            const step = (to - from + 100) % 100;    // 199 to 100 is a step of 1
            if (step > SHARED_MAX_SEQUENCE_STEP) return;
            const distance = previousDistance + nextDistance;
            if (!best || distance < best.distance) best = { previous, from, step, distance };
        });
    });
    if (!best) return null;

    const { previous, from, step } = best;
    const magazine = previous.number[0];

    // One number was skipped between the two headers: this copy is that page
    if (step === 2) return magazine + String((from + 1) % 100).padStart(2, "0");

    // The header before had no rows of its own (e.g. P153 sent three times, the last header damaged): these are its rows
    if (step === 0 || !hasRowsAt(previous.number, previous.at)) return previous.number;
    return null;
}

// & The voted rows of some versions, as a version to compare with
const votedVersion = versions => ({ rows: buildFinalPageFromVersions(versions) });

// & Find pages sent under many page numbers. Returns the decoded pages without those copies, and one entry per page number for them
// * Reports progress (0 to 1) and lets the page redraw now and then, since comparing neighbors takes a few seconds on a long capture
async function separateSharedPages(decodedPages, onProgress = () => { }, unattributed = []) {
    const transmissions = decodedPages
        .flatMap(page => page.versions.map(version => ({ number: page.number, subcode: page.subcode, version })))
        .sort((first, second) => (first.version.receivedAt ?? 0) - (second.version.receivedAt ?? 0));
    const byMagazine = new Map();
    transmissions.forEach((transmission, index) => {
        const magazine = transmission.number[0];
        if (!byMagazine.has(magazine)) byMagazine.set(magazine, []);
        byMagazine.get(magazine).push(index);
    });

    // Link close copies under different page numbers that were sent near each other
    const parent = transmissions.map((transmission, index) => index);
    const root = index => {
        while (parent[index] !== index) index = parent[index] = parent[parent[index]];
        return index;
    };
    let compared = 0;
    let lastProgressTime = performance.now();
    for (const indexes of byMagazine.values()) {
        for (let first = 0; first < indexes.length; first++) {
            if (performance.now() - lastProgressTime > SORT_PROGRESS_INTERVAL_MS) {
                onProgress(compared / transmissions.length);
                await pauseForRedraw();
                lastProgressTime = performance.now();
            }
            compared++;
            for (let second = first + 1; second < Math.min(indexes.length, first + 1 + SHARED_NEIGHBORS); second++) {
                const firstCopy = transmissions[indexes[first]];
                const secondCopy = transmissions[indexes[second]];
                if (firstCopy.number === secondCopy.number) continue;
                const difference = differenceRate(firstCopy.version, secondCopy.version);
                if (difference !== null && difference <= SHARED_CORE_DIFFERENCE) parent[root(indexes[first])] = root(indexes[second]);
            }
        }
    }
    const linked = new Map();
    transmissions.forEach((transmission, index) => {
        const group = root(index);
        if (!linked.has(group)) linked.set(group, []);
        linked.get(group).push(transmission);
    });
    const pageNumberCount = group => new Set(group.map(transmission => transmission.number)).size;

    const sharedEntries = [];
    const sharedVersions = new Set();
    const usedUnattributed = new Set();
    const receivedHeaders = new Set(transmissions.map(transmission => `${transmission.number}@${transmission.version.receivedAt}`));
    const hasRowsAt = (number, at) => receivedHeaders.has(`${number}@${at}`);
    for (let group of linked.values()) {
        if (pageNumberCount(group) < SHARED_MIN_PAGE_NUMBERS) continue;

        // Each page number's usual content, from the transmissions outside the time the page was being sent everywhere
        const first = group[0].version.receivedAt;
        const last = group[group.length - 1].version.receivedAt;
        const magazine = group[0].number[0];
        const isDuring = transmission => transmission.number[0] === magazine
            && transmission.version.receivedAt >= first && transmission.version.receivedAt <= last;
        const usualByNumber = new Map();
        const usualFor = number => {
            if (!usualByNumber.has(number)) {
                const outside = transmissions.filter(transmission => transmission.number === number && !isDuring(transmission));
                usualByNumber.set(number, outside.length ? votedVersion(outside.map(transmission => transmission.version)) : null);
            }
            return usualByNumber.get(number);
        };

        // Copies that match their own page are only pages laid out alike
        const differenceFromOwnPage = transmission => {
            const usual = usualFor(transmission.number);
            return usual ? differenceRate(transmission.version, usual) : null;
        };
        group = group.filter(transmission => {
            const difference = differenceFromOwnPage(transmission);
            return difference === null || difference > SHARED_OWN_PAGE_DIFFERENCE;
        });
        if (pageNumberCount(group) < SHARED_MIN_PAGE_NUMBERS) continue;

        // Damaged copies sent at the same time join if they look more like it than like their own page
        const shared = votedVersion(group.map(transmission => transmission.version));

        // Nearly blank pages look alike under any number (1987-10-28 TBS sends them throughout its magazine 3 data pages), so it needs real text
        if (pageVisibleCharacterCount(shared.rows) < SHARED_MIN_VISIBLE_CHARACTERS) continue;

        // Copies of one page vote to about the same amount of text. Pages that only share a layout (1992-03-10 TBS stock pages:
        // same column headings and footer, different listings) vote to little more than the rows they share
        const copyTexts = group.map(transmission => pageVisibleCharacterCount(transmission.version.rows)).sort((first, second) => first - second);
        const typicalCopyText = copyTexts[Math.floor(copyTexts.length / 2)];
        if (pageVisibleCharacterCount(shared.rows) < typicalCopyText * SHARED_MIN_TEXT_KEPT) continue;

        // A breakdown sweeps through the page numbers once or twice, so each number gets a copy or two. A data stream sending the same
        // pattern again and again under a few numbers (1987-10-28 TBS magazine 3) isn't one
        if (group.length > pageNumberCount(group) * SHARED_MAX_COPIES_PER_NUMBER) continue;
        const inGroup = new Set(group);
        const joining = transmissions.filter(transmission => {
            if (inGroup.has(transmission) || !isDuring(transmission) || sharedVersions.has(transmission.version)) return false;
            const difference = differenceRate(transmission.version, shared);
            if (difference === null || difference > SHARED_JOIN_DIFFERENCE) return false;
            const ownDifference = differenceFromOwnPage(transmission);
            return ownDifference === null || difference < ownDifference;
        });
        // So do copies whose header was damaged or missed, numbered from the headers around them where that can be told.
        // Those that can't still help vote
        const withoutHeader = unattributed
            .filter(copy => String(copy.magazine) === magazine && !usedUnattributed.has(copy)
                && copy.version.receivedAt >= first && copy.version.receivedAt <= last)
            .filter(copy => {
                const difference = differenceRate(copy.version, shared);
                return difference !== null && difference <= SHARED_JOIN_DIFFERENCE;
            });
        withoutHeader.forEach(copy => usedUnattributed.add(copy));
        const numbered = withoutHeader.map(copy => ({ number: guessPageNumber(copy, hasRowsAt), subcode: "0000", version: copy.version, isGuessed: true }));

        group = [...group, ...joining, ...numbered].sort((firstCopy, secondCopy) => firstCopy.version.receivedAt - secondCopy.version.receivedAt);

        // One entry per page number it was sent under, each with every copy (so all of them vote), in broadcast order
        group.forEach(transmission => sharedVersions.add(transmission.version));
        const numbers = [...new Set(group.map(transmission => transmission.number).filter(Boolean))];
        for (const number of numbers) {
            const ownCopy = group.find(transmission => transmission.number === number);
            sharedEntries.push({
                number,
                subcode: ownCopy.subcode,
                subpageId: `shared${first}`,
                sharedAcross: numbers.length,
                versions: group.map((transmission, index) => ({
                    ...transmission.version,
                    sentAs: transmission.number,
                    sentAsGuessed: Boolean(transmission.isGuessed),
                    transmissionNumber: index + 1
                }))
            });
        }
    }

    onProgress(1);
    const unattributedUsed = unattributed.filter(copy => usedUnattributed.has(copy));
    if (sharedEntries.length === 0) return { pages: decodedPages, sharedEntries, unattributedUsed };
    const pages = decodedPages
        .map(page => ({ ...page, versions: page.versions.filter(version => !sharedVersions.has(version)) }))
        .filter(page => page.versions.length > 0);
    return { pages, sharedEntries, unattributedUsed };
}


// & Put each shared page's entry with the other entries of its page number, as that page's last subpage
function addSharedEntries(sortedPages, sharedEntries) {
    if (sharedEntries.length === 0) return sortedPages;
    const result = [...sortedPages];
    for (const entry of sharedEntries) {
        const others = result.filter(page => page.number === entry.number);
        if (others.length === 0) {
            result.push({ ...entry, subpage: null });
            continue;
        }

        // A page number that was one entry becomes subpage 1, keeping its key (subpageId 0 adds nothing to it)
        others.forEach(page => {
            if (page.subpage) return;
            result[result.indexOf(page)] = { ...page, subpageId: page.subpageId ?? 0, subpage: 1 };
        });
        // It takes the page's own subcode, not a damaged one its copy may have had
        const highest = Math.max(...result.filter(page => page.number === entry.number).map(page => page.subpage ?? 0));
        result.push({ ...entry, subcode: others[0].subcode, subpage: highest + 1 });
    }

    // Back into page order; entries of the same page number keep their order (sorting is stable)
    return result.sort((first, second) => first.number.localeCompare(second.number));
}


// & Move each hand-separated transmission out of its entry and into a new subpage entry
// * "sortedPage"s" is left as it was. Entries that change are copied
function applySeparatedTransmissions(sortedPages) {
    if (editorState.separatedTransmissions.size === 0) return sortedPages;

    const result = [];
    for (const page of sortedPages) {
        const separated = page.versions.filter(version => editorState.separatedTransmissions.has(version.receivedAt));
        const remaining = page.versions.filter(version => !editorState.separatedTransmissions.has(version.receivedAt));
        if (separated.length === 0 || remaining.length === 0) {
            result.push(page);
            continue;
        }

        // The entry the transmissions came from keeps its key (subpageId 0 adds nothing to it) but becomes a subpage
        result.push({ ...page, versions: remaining, subpageId: page.subpageId ?? 0, subpage: page.subpage ?? 1 });
        separated.forEach(version =>
            result.push({ ...page, versions: [version], subpageId: `t${version.receivedAt}`, subpage: null }));
    }

    // Number the new subpages after the existing ones of the same page
    const highestByNumber = new Map();
    result.forEach(page => highestByNumber.set(page.number, Math.max(highestByNumber.get(page.number) ?? 0, page.subpage ?? 0)));
    result
        .filter(page => page.subpage === null)
        .sort((first, second) => first.versions[0].receivedAt - second.versions[0].receivedAt)
        .forEach(page => {
            page.subpage = highestByNumber.get(page.number) + 1;
            highestByNumber.set(page.number, page.subpage);
        });

    return result;
}


// & Rebuild the list after separating or rejoining, and show the entry that isToShow picks
function rebuildAfterSeparation(isToShow) {
    editorState.groupedPages = applySeparatedTransmissions(editorState.sortedPages);
    editorState.checkedPageKeys.clear();
    editorState.lastCheckedIndex = null;
    editorState.pages = buildPageList();
    editorState.hasUnsavedChanges = true;
    selectPage(Math.max(0, editorState.pages.findIndex(isToShow)));
}


// & Give the compared transmission (or, when transmissions are split, the selected one) its own subpage entry
function separateTransmission() {
    const page = getSelectedPage();
    if (elements.groupOption && !elements.groupOption.checked) {
        announceStatus("Turn on separating subpages first. Hand-separated subpages are part of that view.");
        return;
    }

    const versionIndex = page.baseVersionIndex ?? editorState.comparedVersionIndex;
    const version = page.versions[versionIndex];
    if (version.receivedAt === undefined) {
        announceStatus("This capture was decoded without transmission positions. Open the T42 again to separate transmissions.");
        return;
    }
    const entryVersions = editorState.groupedPages.find(entry => entry.versions.includes(version))?.versions ?? [];
    if (entryVersions.length < 2) {
        announceStatus(`${pageLabel(page)} only has this one transmission, so it's already on its own.`);
        return;
    }

    editorState.separatedTransmissions.add(version.receivedAt);
    rebuildAfterSeparation(entry => entry.subpageId === `t${version.receivedAt}`);
    const transmissionLabel = page.transmission ? `P${page.number} #${page.transmission}` : `Version ${versionIndex + 1} of P${page.number}`;
    announceStatus(`${transmissionLabel} is now its own subpage. Edit it like any other entry. \"Rejoin\" puts it back.`);
}


// & Put a hand-separated subpage back into the entry it came from
function rejoinTransmission() {
    const page = getSelectedPage();
    const separated = page.versions.filter(version => editorState.separatedTransmissions.has(version.receivedAt));
    if (!String(page.subpageId ?? "").startsWith("t") || separated.length === 0) {
        announceStatus(`${pageLabel(page)} wasn't separated by hand; nothing to rejoin.`);
        return;
    }

    separated.forEach(version => editorState.separatedTransmissions.delete(version.receivedAt));
    editorState.editedPageRows.delete(pageKey(page));
    rebuildAfterSeparation(entry => entry.number === page.number && entry.versions.includes(separated[0]));
    announceStatus(`Rejoined the transmission to P${page.number}. Edits made to it as a separate subpage were discarded.`);
}


// & Load new set of decoded pages
async function loadPages(decodedPages, { separatedTransmissions = [], unattributed = [], onProgress = () => { } } = {}) {

    // Number each transmission in capture order, so it keeps its number when subpages are separated
    decodedPages.forEach(page => page.versions.forEach((version, versionIndex) => { version.transmissionNumber = versionIndex + 1; }));
    // The first part of the progress goes to finding pages sent under many page numbers, the rest to sorting out subpages
    const { pages: pagesToSort, sharedEntries, unattributedUsed } = await separateSharedPages(decodedPages, share => onProgress(share * SHARED_SEARCH_SHARE_OF_PROGRESS), unattributed);
    const sortedPages = addSharedEntries(
        await sortOutSubpagesWithProgress(pagesToSort, share => onProgress(SHARED_SEARCH_SHARE_OF_PROGRESS + share * (1 - SHARED_SEARCH_SHARE_OF_PROGRESS))),
        sharedEntries);
    editorState.unattributed = unattributedUsed;
    editorState.decodedPages = decodedPages;
    editorState.sortedPages = sortedPages;
    editorState.separatedTransmissions = new Set(separatedTransmissions);
    editorState.groupedPages = applySeparatedTransmissions(editorState.sortedPages);
    editorState.removedPageKeys.clear();
    editorState.removalSteps = [];
    editorState.sportScreenSchemes.clear();
    editorState.subpageOrder.clear();
    editorState.editedPageRows.clear();
    editorState.importedPages.clear();
    editorState.rowsFromOtherSamples.clear();
    editorState.checkedPageKeys.clear();
    editorState.lastCheckedIndex = null;
    editorState.hasUnsavedChanges = false;
    editorState.pages = buildPageList();
    selectPage(0);
}


// & Blank viewers and empty panels, shown before a file is opened
function showEmptyEditor() {
    editorState.selectedPageIndex = -1;
    editorState.finalPageRows = [];
    editorState.startingRows = [];
    editorState.selection = null;
    editorState.finalSelection = null;
    editorState.undoHistory = [];

    const blankRows = Array(ROW_COUNT).fill(null);
    drawPage(elements.finalCanvas, blankRows, { highlightMissingRows: false, showRowNumbers: true, crispText: true });
    drawPage(elements.comparedCanvas, blankRows, { highlightMissingRows: false, showRowNumbers: true, crispText: true });

    renderPageList();
    elements.versionStrip.innerHTML = "";
    elements.comparisonTableBody.innerHTML = "";
    elements.finalText.textContent = "";
    elements.comparedText.textContent = "";
    elements.comparedCaption.textContent = "Compared version";
    elements.pageNumberInput.value = "";
    elements.subcodeInput.value = "";
}


// & Find the other transmission that shares the most identical rows with this one. In a raw capture, that is most likely the same subpage from another rotation.
function mostSimilarVersionIndex(versions, baseIndex, candidateIndices = versions.map((version, versionIndex) => versionIndex)) {
    const baseRows = versions[baseIndex].rows;
    let bestIndex = -1;
    let bestScore = -1;

    candidateIndices.forEach(versionIndex => {
        const version = versions[versionIndex];
        if (versionIndex === baseIndex) return;
        let matchingRows = 0;

        // Row 0 is the header, which changes every time
        for (let rowNumber = 1; rowNumber < ROW_COUNT; rowNumber++) {
            const baseRow = baseRows[rowNumber];
            const otherRow = version.rows[rowNumber];
            if (baseRow && otherRow && rowsMatch(baseRow, otherRow)) matchingRows++;
        }

        // A transmission that passes the same-subpage test always beats one that doesn't
        if (looksLikeSameSubpage(versions[baseIndex], version)) matchingRows += 100;
        if (matchingRows > bestScore) {
            bestScore = matchingRows;
            bestIndex = versionIndex;
        }
    });

    return bestIndex === -1 ? baseIndex : bestIndex;
}


// & Select a page. startOver throws away this entry's edits (used by "Rebuild Final Page").
function selectPage(pageIndex, { startOver = false } = {}) {
    if (!editorState.pages[pageIndex]) {
        showEmptyEditor();
        return;
    }
    editorState.selectedPageIndex = pageIndex;

    const page = getSelectedPage();
    if (startOver) {
        editorState.editedPageRows.delete(pageKey(page));
        editorState.importedPages.delete(pageKey(page));
        editorState.rowsFromOtherSamples.delete(pageKey(page));
    }
    const savedRows = editorState.editedPageRows.get(pageKey(page));

    // Split mode: compare with the most similar other transmission. Otherwise, start with version 1
    editorState.comparedVersionIndex = page.baseVersionIndex !== undefined
        ? mostSimilarVersionIndex(page.versions, page.baseVersionIndex)
        : 0;
    // Kept apart from the rows being edited, so changes can be highlighted against it
    editorState.startingRows = startingRowsFor(page);
    editorState.finalPageRows = savedRows ?? editorState.startingRows.map(rowBytes => rowBytes ? rowBytes.slice() : null);

    editorState.cursor = { column: 0, row: 0 };
    editorState.selection = null;
    editorState.finalSelection = null;
    editorState.undoHistory = [];
    renderEverything();
    if (savedRows) {
        announceStatus(`${pageLabel(page)}: the final edited page.`);
        return;
    }
    announceStatus(page.baseVersionIndex !== undefined
        ? `${pageLabel(page)}: final page copied from transmission ${page.transmission}`
        + (page.subpage ? ` (this subpage was sent ${page.versions.length} times).` : ` of ${page.versions.length}.`)
        : `${pageLabel(page)}: final page built from ${page.versions.length} version(s).`
    );
}


// & A row that was never received is null, so typing into it will first create a blank row
function getOrCreateFinalRow(rowNumber) {
    if (!editorState.finalPageRows[rowNumber]) {
        editorState.finalPageRows[rowNumber] = Array(COLUMN_COUNT).fill(SPACE);
    }
    return editorState.finalPageRows[rowNumber];
}


// & Set the necessary byte at the cursor position
function setByteAtCursor(byteValue) {
    getOrCreateFinalRow(editorState.cursor.row)[editorState.cursor.column] = byteValue;
}


// & Write the byte
function writeByteAtCursor(byteValue) {
    saveUndoStep();
    setByteAtCursor(byteValue);
    moveCursor(1, 0);
    renderEverything();
}


// & Typed keys always give text, never block graphics
function typeCharacterAtCursor(byteValue) {
    const { column, row } = editorState.cursor;
    if (byteValue === SPACE || !editorState.finalPageRows[row]) {
        writeByteAtCursor(byteValue);
        return;
    }

    saveUndoStep();
    const rowBytes = getOrCreateFinalRow(row);
    const originalBytes = rowBytes.slice();
    const attributes = attributesBefore(rowBytes, column);
    let letterColumn = column;

    if (attributes.isMosaic) {
        const textCode = attributes.foreground;
        if (column > 0 && rowBytes[column - 1] === SPACE) {
            rowBytes[column - 1] = textCode;
        } else {
            rowBytes[column] = textCode;
            letterColumn = column + 1;
        }
    }

    if (letterColumn < COLUMN_COUNT) {
        rowBytes[letterColumn] = byteValue;
        if (!switchBackAfter(rowBytes, originalBytes, letterColumn + 1)) {
            announceStatus("No space after this letter for a mosaic code; the characters to its right may now show as text. Undo to put it back.");
        }
    }

    editorState.cursor.column = letterColumn;
    moveCursor(1, 0);
    renderEverything();
}


// & Erase the byte before the cursor is deleting a character
function eraseBeforeCursor() {
    saveUndoStep();
    moveCursor(-1, 0);
    setByteAtCursor(SPACE);
    renderEverything();
}


// & Move the cursor as someone types
function moveCursor(columnStep, rowStep) {
    editorState.cursor.column = clampColumn(editorState.cursor.column + columnStep);
    editorState.cursor.row = clampRow(editorState.cursor.row + rowStep);
    renderPageViews();
    renderCursorDetails();
}


/*
* *** ! SportScreen descrambling ! ***
* On Later Electra samples, there are pages for sports subscription services: SportScreen, HSW, SuperSCREEN, and CSW.
* Rows 1-22 were scrambled so only their own decoders could read them. The scrambled lines appear as random text and mosaic characters.
* These services shared the same encryption system.
* Each 7-bit character is XORed with a 20-column pattern that starts at column 3; nothing else changes it. XOR undoes itself, so the same step scrambles the page again
* Later pages (1996 TBS P286-P2B9: CBK and NHL lines, ProPicks, scores) use a second key: the same for columns 0-9, then a 6-byte cycle from column 10.
* Some later pages also scramble all of row 23 instead of just the code at its start. The key that turns the most blank cells back into spaces is used
*/

// ! Key for descrambling SportScreen pages
const SPORTSCREEN_KEY = [
    0x04, 0x05, 0x3e, 0x06,
    0x0a, 0x08, 0x09, 0x09,
    0x08, 0x0a, 0x06, 0x3e,
    0x05, 0x04, 0x03, 0x20,
    0x01, 0x01, 0x20, 0x03
];

// ! The first and last rows to look at
const SPORTSCREEN_FIRST_ROW = 1;
const SPORTSCREEN_LAST_ROW = 22;

// ! Row 23 is partially left alone because the phone number is plaintext, but the text before it is de-scrambled
const SPORTSCREEN_FOOTER_ROW = 23;

// ! The later key's cycle, from column 10
const SPORTSCREEN_LATER_CYCLE = [0x20, 0x01, 0x3e, 0x05, 0x04, 0x03];
const SPORTSCREEN_LATER_FROM_COLUMN = 10;
const SPORTSCREEN_SCHEMES = ["original", "later"];

const sportScreenKeyFor = (column, scheme = "original") => scheme === "later" && column >= SPORTSCREEN_LATER_FROM_COLUMN
    ? SPORTSCREEN_LATER_CYCLE[(column - SPORTSCREEN_LATER_FROM_COLUMN) % SPORTSCREEN_LATER_CYCLE.length]
    : SPORTSCREEN_KEY[(column - 3 + SPORTSCREEN_KEY.length) % SPORTSCREEN_KEY.length];

// & Blank cells in one row both ways, for one key
function countRowBlanks(rowBytes, scheme) {
    let readableBlanks = 0;
    let scrambledBlanks = 0;
    (rowBytes ?? []).forEach((byteValue, column) => {
        const value = byteValue & SEVEN_BIT_MASK;
        if (value === SPACE) readableBlanks++;
        else if (value === (SPACE ^ sportScreenKeyFor(column, scheme))) scrambledBlanks++;
    });
    return { readableBlanks, scrambledBlanks };
}

// & The key a scrambled page uses. The later key has to find clearly more scrambled blank cells (it matches all 40 columns of a
// & later page, the original only the first 10), so a page that neither reads well stays with the original
const SPORTSCREEN_LATER_KEY_MARGIN = 1.5;
function sportScreenSchemeOf(pageRows) {
    const original = countSportScreenBlanks(pageRows, "original").scrambledBlanks;
    const later = countSportScreenBlanks(pageRows, "later").scrambledBlanks;
    return later > original * SPORTSCREEN_LATER_KEY_MARGIN ? "later" : "original";
}

// & Whether all of row 23 is scrambled (later pages), rather than only the code at its start
// * Judged on columns 20-37: older footers have plain text there ("SportScreen 1-702-734-8212"), later ones scrambled blanks.
// * Columns 38-39 are scrambled blanks on every footer
const WHOLE_FOOTER_FIRST_COLUMN = 20;
const WHOLE_FOOTER_LAST_COLUMN = 37;
function isWholeFooterScrambled(footer, scheme) {
    const part = (footer ?? []).map((byteValue, column) => column >= WHOLE_FOOTER_FIRST_COLUMN && column <= WHOLE_FOOTER_LAST_COLUMN ? byteValue : null);
    const { readableBlanks, scrambledBlanks } = countRowBlanks(part, scheme);
    return scrambledBlanks >= SPORTSCREEN_CODE_COLUMNS && scrambledBlanks > readableBlanks;
}

// & Count blank cells both ways: plain spaces and spaces scrambled with their column's key
function countSportScreenBlanks(pageRows, scheme = "original") {

    // Get raw row counts
    let readableBlanks = 0;
    let scrambledBlanks = 0;

    // Examine only the SportScreen rows
    for (let rowNumber = SPORTSCREEN_FIRST_ROW; rowNumber <= SPORTSCREEN_LAST_ROW; rowNumber++) {

        // Examine each row. Defensive programming applied so an empty array is used if "pageRows[rowNumber]" doesn't exist
        (pageRows[rowNumber] ?? []).forEach((byteValue, column) => {

            // Strip high bit and keep only the row 7 bits
            const value = byteValue & SEVEN_BIT_MASK;

            // If a space (0x20), count them
            if (value === SPACE) readableBlanks++;

            // Detect a scrambled space
            else if (value === (SPACE ^ sportScreenKeyFor(column, scheme))) scrambledBlanks++;
        });
    }
    return { readableBlanks, scrambledBlanks };
}

// & Figure out if the current page is a scrambled page
// * Row 23 is never changed by unscrambling and every one of these services ends it with two scrambled spaces (bytes 00 21 in columns 38-39). Older SportScreen footers also name the service
// * A page still scrambled is also recognized by at least a row's worth of scrambled spaces
function isSportScreenPage(pageRows) {

    // ^ 1. Check for a scrambled footer
    const footer = (pageRows[SPORTSCREEN_FOOTER_ROW] ?? []).map(byteValue => byteValue & SEVEN_BIT_MASK);

    // ^ 2. If there are scrambled bits at columns 38 and 39 in the footer row, the page is a SportScreen page
    if (SPORTSCREEN_SCHEMES.some(scheme => footer[38] === (SPACE ^ sportScreenKeyFor(38, scheme)) && footer[39] === (SPACE ^ sportScreenKeyFor(39, scheme)))) return true;

    // ^ 3. Check and see if the footer includes "SportScreen" in plaintext
    if (String.fromCharCode(...footer).includes("SportScreen")) return true;

    // If none of those 3 worked, fall back to statistical detection
    const { readableBlanks, scrambledBlanks } = countSportScreenBlanks(pageRows, sportScreenSchemeOf(pageRows));
    return scrambledBlanks >= COLUMN_COUNT && scrambledBlanks > readableBlanks;
}

// & If the page is currently scrambled, a space becomes its column's key value XOR space. Blank cells are mostly spaces when readable
function isSportScreenScrambled(pageRows) {
    const { readableBlanks, scrambledBlanks } = countSportScreenBlanks(pageRows, sportScreenSchemeOf(pageRows));
    return scrambledBlanks > readableBlanks;
}

// ^ Columns 32-39 come in a separate extension packet. When it was lost, the converter fills them with plain spaces
const EXTENSION_FIRST_COLUMN = 32;
const hasMissingEnd = rowBytes => rowBytes.slice(EXTENSION_FIRST_COLUMN, COLUMN_COUNT).every(byteValue => (byteValue & SEVEN_BIT_MASK) === SPACE);

// ^ There are 8 columns in the SportScreen footer that are scrambled. Store only these columns
const SPORTSCREEN_CODE_COLUMNS = 8;

// ^ 3 categories of valid code characters: spaces (0x20), numbers (0x30 - 0x39), and uppercase letters (A-Z)
const isCodeCharacter = byteValue => byteValue === SPACE || (byteValue >= 0x30 && byteValue <= 0x39) || (byteValue >= 0x41 && byteValue <= 0x5a);

// ^ Apply the XOR de-scrambling code only those specific columns in the footer
const toggledFooterCode = footer => footer.map((byteValue, column) => column < SPORTSCREEN_CODE_COLUMNS ? (byteValue & SEVEN_BIT_MASK) ^ sportScreenKeyFor(column) : byteValue);

// & Determine if the code is scrambled
function isFooterCodeScrambled(footer) {

    // Take first 8 bytes, keep only bytes that look like valid characters, then count them
    const codeCharacters = rowBytes => rowBytes.slice(0, SPORTSCREEN_CODE_COLUMNS).filter(byteValue => isCodeCharacter(byteValue & SEVEN_BIT_MASK)).length;

    // Compare columns before and after toggling
    return codeCharacters(toggledFooterCode(footer)) > codeCharacters(footer);
}


/*
* *** ! Mel Stewart's Picks descrambling ! *** ----
* On later Electra samples, Mel Stewart's Picks used a different encryption scheme.
* Each character's last three bits are swapped in pairs (1 becomes 4, 2 becomes 7, and 3 becomes 6, for example; this is based on XOR 5.
* Characters ending in 0 or 5 are left alone. So "CJJQGDII" is FOOTBALL, while spaces, P, H, E and M look untouched.
* It applies to every row except the header.
* These pages have no noticeable blank pattern, so they are recognized by words; this means that un-swapping must turn up common words such as these: "THE", "FOR", "CALL", and "FINAL").
*/

// ^ How an unscrambled letter-swap page is remembered in sportScreenSchemes
const LETTER_SWAP_SCHEME = "letterSwap";

// ^ Start with the first and last rows
const LETTER_SWAP_FIRST_ROW = 1;
const LETTER_SWAP_LAST_ROW = 24;

// ^ 3 recognizable words must be detected at minimum for decryption to be applied
const LETTER_SWAP_MIN_WORDS = 3;

// ! This is required for the letter swap. If this wasn't here, every row would be affected regardless of whether it used letter-swap
const LETTER_SWAP_WORDS = new Set(`THE AND FOR OF TO IS IN ON AT BY OR NOT ARE ALL CALL CALLS FREE NEWS ONLY WITH FROM THIS
    THAT YOUR YOU OUR DAY DAYS WEEK TODAY TIME TIMES LINE LINES OPEN FINAL SCORE SCORES GAME GAMES PICKS PICK BEST PLAY PLAYS
    SPORTS FOOTBALL BASKETBALL BASEBALL HOCKEY COLLEGE NFL NBA NHL OVER UNDER TOTAL EASTERN INFORMATION MATTER LAWS
    NATIONAL ASSOCIATION LEAGUE CONFERENCE DIVISION TEAM TEAMS WIN WON WINS LOST LOSS POINTS HALF QUARTER PERIOD
    SUN MON TUE WED THU FRI SAT JAN FEB MAR APR MAY JUN JUL AUG SEP SEPT OCT NOV DEC`.split(/\s+/)
);

// ^ Swap the binary bits. Only the last low 7 bits need to be XOR'd. Flip only bits 0 and 2 (e.g. 010 becomes 111 and 011 becomes 110)
// * Control characters are not to be swapped. If the bottom 3 bits are 000 and 101, leave it alone
const swapLetterBits = byteValue => (byteValue < SPACE || [0, 5].includes(byteValue & 7) ? byteValue : byteValue ^ 5);

// & How many common words a page's text contains
function countCommonWords(rows) {
    let text = "";

    // Extract rows 1-24
    for (let rowNumber = LETTER_SWAP_FIRST_ROW; rowNumber <= LETTER_SWAP_LAST_ROW; rowNumber++) {
        text += String.fromCharCode(...(rows[rowNumber] ?? []).map(byteValue => {

            // Converted to printable ASCII characters
            const value = byteValue & SEVEN_BIT_MASK;
            return value >= SPACE && value < 0x7f ? value : SPACE;
        })) + " ";
    }

    // Extract letter sequences then count how many of those words appear in the known word list
    return (text.match(/[A-Za-z]+/g) ?? []).filter(word => LETTER_SWAP_WORDS.has(word.toUpperCase())).length;
}

// ^ Create rows with the letter swap applied
const letterSwappedRows = rows => rows.map((rowBytes, rowNumber) =>
    // !
    rowBytes && rowNumber >= LETTER_SWAP_FIRST_ROW && rowNumber <= LETTER_SWAP_LAST_ROW
        ? rowBytes.map(byteValue => swapLetterBits(byteValue & SEVEN_BIT_MASK))
        : rowBytes);

// & Figure out if the current page is scrambled with letter-swap. The page must reveal many more common words than it currently shows
function isLetterSwapped(rows) {

    // Get how many recognizable words are visible
    const shownWords = countCommonWords(rows);

    // Get how many recognizable words appear if the letter-swap is applied
    const swappedWords = countCommonWords(letterSwappedRows(rows));

    // Return the swapped words
    return swappedWords >= LETTER_SWAP_MIN_WORDS && swappedWords > shownWords * 2;
}


// & Unscramble or re-scramble the final page
function toggleSportScreenScrambling() {

    // ^ If the current page is a Mel Stewart (letter-swap) page and not a SportScreen (XOR) page
    // * Once unscrambled, the page reads normally and no longer looks letter-swapped, so it's remembered (in saved work too) as one
    // * that can be scrambled again. Edits made in between are scrambled along with the rest
    const entryKey = pageKey(getSelectedPage());
    const wasLetterSwapped = editorState.sportScreenSchemes.get(entryKey)?.scheme === LETTER_SWAP_SCHEME;
    const isSwappedNow = !isSportScreenPage(editorState.finalPageRows) && isLetterSwapped(editorState.finalPageRows);
    if (isSwappedNow || wasLetterSwapped) {
        saveUndoStep();
        letterSwappedRows(editorState.finalPageRows).forEach((rowBytes, rowNumber) => { editorState.finalPageRows[rowNumber] = rowBytes; });
        editorState.sportScreenSchemes.set(entryKey, { scheme: LETTER_SWAP_SCHEME });
        rememberEdits();
        renderEverything();
        announceStatus(isSwappedNow
            ? `${pageLabel(getSelectedPage())} is unscrambled using letter-swap. Use the same button again to scramble it as it was sent; your edits are kept.`
            : `${pageLabel(getSelectedPage())} has been re-scrambled with letter-swap, including your edits. Undo to go back.`);
        return;
    }

    // ^ If the current page is not a SportScreen page, leave it alone
    // * A page unscrambled here counts as one even when it no longer looks it: pages whose whole footer was scrambled lose the
    // * scrambled blanks at the end of row 23 that otherwise identify them (1993 P288, P289, P291)
    const remembered = editorState.sportScreenSchemes.get(entryKey);
    const rememberedXor = remembered && remembered.scheme !== LETTER_SWAP_SCHEME ? remembered : null;
    if (!rememberedXor && !isSportScreenPage(editorState.finalPageRows)) {
        announceStatus("This page isn't scrambled. It isn't one of the scrambles subcarrier services (SportScreen, HSW, SuperSCREEN, CSW) or a letter-swapped page (Mel Stewart's Picks).");
        return;
    }

    saveUndoStep();

    // Scrambled or not, judged with the key the page was unscrambled with when it's known
    const isScrambledWith = (rows, scheme) => {
        const { readableBlanks, scrambledBlanks } = countSportScreenBlanks(rows, scheme);
        return scrambledBlanks > readableBlanks;
    };
    const isUnscrambling = rememberedXor
        ? isScrambledWith(editorState.finalPageRows, rememberedXor.scheme)
        : isSportScreenScrambled(editorState.finalPageRows);

    // Which key and footer style: worked out from the scrambled page, and remembered for scrambling it again
    const key = entryKey;
    const footer = editorState.finalPageRows[SPORTSCREEN_FOOTER_ROW];
    if (isUnscrambling && !rememberedXor) {
        const scheme = sportScreenSchemeOf(editorState.finalPageRows);
        editorState.sportScreenSchemes.set(key, { scheme, wholeFooter: Boolean(footer) && isWholeFooterScrambled(footer, scheme) });
    }
    const { scheme, wholeFooter } = editorState.sportScreenSchemes.get(key) ?? { scheme: "original", wholeFooter: false };
    const xorRow = (rowBytes, lastColumn = COLUMN_COUNT - 1) => rowBytes.forEach((byteValue, column) => {
        if (column <= lastColumn) rowBytes[column] = (byteValue & SEVEN_BIT_MASK) ^ sportScreenKeyFor(column, scheme);
    });

    // Rows whose columns 32-39 never arrived (their extension packet was lost, so the converter left plain spaces) are left as spaces.
    // Scrambled, those columns are never plain spaces, as no column's key there is 0. They're remembered so scrambling again leaves them too
    const rows = editorState.finalPageRows;
    if (isUnscrambling) {
        const missingEnds = [];
        for (let rowNumber = SPORTSCREEN_FIRST_ROW; rowNumber <= SPORTSCREEN_LAST_ROW; rowNumber++) {
            if (rows[rowNumber] && hasMissingEnd(rows[rowNumber])) missingEnds.push(rowNumber);
        }
        editorState.sportScreenSchemes.set(key, { ...editorState.sportScreenSchemes.get(key), missingEnds });
    }
    const missingEnds = new Set(editorState.sportScreenSchemes.get(key)?.missingEnds ?? []);

    // ^ If the current page is a SportScreen page, apply descrambling
    for (let rowNumber = SPORTSCREEN_FIRST_ROW; rowNumber <= SPORTSCREEN_LAST_ROW; rowNumber++) {
        const rowBytes = rows[rowNumber];
        if (rowBytes) xorRow(rowBytes, missingEnds.has(rowNumber) ? EXTENSION_FIRST_COLUMN - 1 : COLUMN_COUNT - 1);
    }

    // Row 23: all of it on later pages, otherwise only the code at its start
    if (footer && wholeFooter) xorRow(footer);
    else if (footer && isFooterCodeScrambled(footer) === isUnscrambling) editorState.finalPageRows[SPORTSCREEN_FOOTER_ROW] = toggledFooterCode(footer);

    renderEverything();

    announceStatus(!isUnscrambling
        ? `${pageLabel(getSelectedPage())} has been re-scrambled, as was seen by those without a decoder. Undo to go back.`
        : `${pageLabel(getSelectedPage())} is unscrambled. Rows 1-22 now read as how those with a decoder saw them; Undo to go back.`);
}


// & Fill rows missing in final version with rows from the compared version
function fillMissingRowsFromComparedVersion() {
    const comparedRows = getComparedRows();
    saveUndoStep();
    let filledCount = 0;
    for (let rowNumber = 0; rowNumber < ROW_COUNT; rowNumber++) {
        if (!editorState.finalPageRows[rowNumber] && comparedRows[rowNumber]) {
            editorState.finalPageRows[rowNumber] = comparedRows[rowNumber].slice();
            filledCount++
        }
    }

    renderEverything();
    announceStatus(filledCount
        ? `Filled ${filledCount} missing row(s) from ${comparedVersionLabel()}.`
        : "Nothing to fill from this version."
    );
}


// & Apply hex value from inspector
function applyHexFromInspector() {
    const byteValue = parseInt(elements.cursorHexInput.value, 16);

    if (Number.isNaN(byteValue) || byteValue > LAST_BYTE) {
        announceStatus("Enter a hex value from 00 to 7F.")
        return;
    }

    saveUndoStep();
    setByteAtCursor(byteValue);
    renderEverything();
}


// & Download file
function downloadFile(fileName, blob) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = fileName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// Pages are drawn at twice the on-screen size, 960 × 1000, the same as Decode-Orc's images
const PNG_EXPORT_SCALE = 2;

// & The final page to export for an entry is the one on screen for the selected entry, otherwise its saved edits or the page built from its versions
function rowsForExport(page, pageIndex) {
    if (pageIndex === editorState.selectedPageIndex) return editorState.finalPageRows;
    return editorState.editedPageRows.get(pageKey(page)) ?? startingRowsFor(page);
}

// & Draw a page and turn it into a PNG
// & Make exported images pixel-sharp, like a TV and Decode-Orc
// * The browser smooths the font's edges with in-between shades (gray around white text, dark cyan around cyan text), which makes text look slightly blurry
// * Every teletext color has each of red, green and blue either fully on or fully off, so rounding each channel to 0 or 255 puts every pixel back on its nearest teletext color
function snapToTeletextColors(canvas) {
    const context = canvas.getContext("2d");
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = image.data;
    for (let index = 0; index < pixels.length; index += 4) {
        pixels[index] = pixels[index] >= 128 ? 255 : 0;
        pixels[index + 1] = pixels[index + 1] >= 128 ? 255 : 0;
        pixels[index + 2] = pixels[index + 2] >= 128 ? 255 : 0;
        pixels[index + 3] = 255;
    }
    context.putImageData(image, 0, 0);
}

function renderPageAsPNG(pageRows) {
    return new Promise((resolve, reject) => {
        const canvas = document.createElement("canvas");
        drawPage(canvas, pageRows, {
            highlightMissingRows: false,
            revealConcealed: elements.revealOption.checked,
            scale: PNG_EXPORT_SCALE,
            doubleHeight: true
        });
        snapToTeletextColors(canvas);
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("the browser couldn't make the image")), "image/png");
    });
}

// & Export the page being edited as one PNG
async function exportCurrentPageAsPNG() {
    const page = getSelectedPage();
    try {
        const blob = await renderPageAsPNG(editorState.finalPageRows);
        downloadFile(`${exportFileName(page)}.png`, blob);
        announceStatus(`Exported ${pageLabel(page)} as a 960 × 1000 PNG.`);
    } catch (error) {
        announceStatus(`Couldn't export PNG: ${error.message}.`);
    }
}

// & Export every entry in the list as PNGs and put them into a ZIP file
let isExportingImages = false;
async function exportAllPagesAsPNG() {
    if (isExportingImages) return;
    isExportingImages = true;

    try {
        const files = [];
        const usedNames = new Set();
        for (const [pageIndex, page] of editorState.pages.entries()) {
            if (pageIndex % 10 === 0) announceStatus(`Making images: ${pageIndex} of ${editorState.pages.length}...`);

            let name = exportFileName(page);
            for (let copy = 2; usedNames.has(name); copy++) name = `${exportFileName(page)}-${copy}`;
            usedNames.add(name);

            const blob = await renderPageAsPNG(rowsForExport(page, pageIndex));
            files.push({ name: `${name}.png`, bytes: new Uint8Array(await blob.arrayBuffer()) });
        }

        const baseName = editorState.sourceFileName.replace(/\.[^.]+$/, "");
        downloadFile(`${baseName}-pages-png.zip`, createZip(files));
        announceStatus(`Exported ${files.length} page(s) as 960 × 1000 PNGs in ${baseName}-pages-png.zip; ${editorState.removedPageKeys.size} removed page(s) left out.`);
    } catch (error) {
        announceStatus(`Couldn't export PNG files: ${error.message}.`);
    } finally {
        isExportingImages = false;
    }
}

// ! Create the ZIP
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let value = 0; value < 256; value++) {
        let crc = value;
        for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
        table[value] = crc >>> 0;
    }
    return table;
})();

// & Checksum every ZIP entry needs
function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byteValue of bytes) crc = CRC32_TABLE[(crc ^ byteValue) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

// & Build a ZIP file from [{ name, bytes }]
function createZip(files) {
    const encoder = new TextEncoder();
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const UTF8_NAMES = 0x0800;

    const fileParts = [];
    const directoryParts = [];
    let offset = 0;

    for (const { name, bytes } of files) {
        const nameBytes = encoder.encode(name);
        const checksum = crc32(bytes);

        const localHeader = new DataView(new ArrayBuffer(30));
        localHeader.setUint32(0, 0x04034b50, true);
        localHeader.setUint16(4, 20, true);
        localHeader.setUint16(6, UTF8_NAMES, true);
        localHeader.setUint16(8, 0, true);
        localHeader.setUint16(10, dosTime, true);
        localHeader.setUint16(12, dosDate, true);
        localHeader.setUint32(14, checksum, true);
        localHeader.setUint32(18, bytes.length, true);
        localHeader.setUint32(22, bytes.length, true);
        localHeader.setUint16(26, nameBytes.length, true);
        localHeader.setUint16(28, 0, true);
        fileParts.push(localHeader, nameBytes, bytes);

        const directoryEntry = new DataView(new ArrayBuffer(46));
        directoryEntry.setUint32(0, 0x02014b50, true);
        directoryEntry.setUint16(4, 20, true);
        directoryEntry.setUint16(6, 20, true);
        directoryEntry.setUint16(8, UTF8_NAMES, true);
        directoryEntry.setUint16(10, 0, true);
        directoryEntry.setUint16(12, dosTime, true);
        directoryEntry.setUint16(14, dosDate, true);
        directoryEntry.setUint32(16, checksum, true);
        directoryEntry.setUint32(20, bytes.length, true);
        directoryEntry.setUint32(24, bytes.length, true);
        directoryEntry.setUint16(28, nameBytes.length, true);
        directoryEntry.setUint32(42, offset, true);
        directoryParts.push(directoryEntry, nameBytes);

        offset += 30 + nameBytes.length + bytes.length;
    }

    const directorySize = directoryParts.reduce((total, part) => total + part.byteLength, 0);
    const endRecord = new DataView(new ArrayBuffer(22));
    endRecord.setUint32(0, 0x06054b50, true);
    endRecord.setUint16(8, files.length, true);
    endRecord.setUint16(10, files.length, true);
    endRecord.setUint32(12, directorySize, true);
    endRecord.setUint32(16, offset, true);

    return new Blob([...fileParts, ...directoryParts, endRecord], { type: "application/zip" });
}


// & Export every entry still in the list as one JSON file
function votedFlagsFor(page) {
    if (page.baseVersionIndex !== undefined) return page.versions[page.baseVersionIndex].flags ?? [];

    const counts = new Map();
    page.versions.forEach(version => (version.flags ?? []).forEach(flag => counts.set(flag, (counts.get(flag) ?? 0) + 1)));
    return [...counts]
        .filter(([, count]) => count * 2 > page.versions.length)
        .map(([flag]) => flag)
        .sort((first, second) => first - second);
}


// & Export all pages in a JSON file
function exportAllPagesAsJSON() {
    const exportedPages = editorState.pages.map(page => {
        const key = pageKey(page);
        const sourceVersion = page.versions[page.baseVersionIndex ?? 0];
        const exportedPage = {
            page: page.number,
            subcode: shownSubcode(page) ?? sourceVersion.subcode ?? "",
            flags: votedFlagsFor(page),
            edited: editorState.editedPageRows.has(key),
            rows: editorState.editedPageRows.get(key) ?? startingRowsFor(page)
        };
        if (shownSubpage(page)) exportedPage.subpage = shownSubpage(page);
        if (page.transmission) exportedPage.transmission = page.transmission;

        // A page imported from another sample says where from, so the archive shows it wasn't rebuilt from this broadcast
        if (editorState.importedPages.has(key) && exportedPage.edited) exportedPage.importedFrom = editorState.importedPages.get(key);

        // Rows with characters pasted from another sample, e.g. [{ source: "1990-03-06_KOIN.t42, P114 subpage 1", rows: [3, 4, 5] }]
        const pastedFromOtherSamples = editorState.rowsFromOtherSamples.get(key);
        if (pastedFromOtherSamples?.size && exportedPage.edited) {
            const bySource = new Map();
            [...pastedFromOtherSamples].sort((first, second) => first[0] - second[0]).forEach(([rowNumber, source]) => {
                if (!bySource.has(source)) bySource.set(source, []);
                bySource.get(source).push(rowNumber);
            });
            exportedPage.rowsFromOtherSamples = [...bySource].map(([source, rows]) => ({ source, rows }));
        }
        return exportedPage;
    });

    const exportData = {
        source: editorState.sourceFileName,
        removedCount: editorState.removedPageKeys.size,
        pages: exportedPages
    };
    const json = JSON.stringify(exportData, null, 2);
    const baseName = editorState.sourceFileName.replace(/\.[^.]+$/, "");
    downloadFile(`${baseName}-final.json`, new Blob([json], { type: "application/json" }));
    announceStatus(`Exported ${exportedPages.length} page(s); ${editorState.removedPageKeys.size} removed page(s) left out.`);
}

// ! Export as a capture (T42 or T34)
/*
* Writes the final pages (edited, or as voted) back out as teletext packets, one transmission per entry, in page order,
* so they can be opened in other teletext tools, or in this editor again. Removed pages are left out.
*   T42: 42 bytes a packet; 2 address bytes, then 40 columns (a header has 8 bytes of page number, subcode and control bits, then columns 8-39)
*   T34: 34 bytes a packet, as sent on 525-line (NTSC) systems; 2 address bytes, then columns 0-31 (a header: 8 control bytes, then columns 8-31).
*        Columns 32-39 go in extension packets on magazine M+4, rows 1/4/8/12/16/20, each holding 8 columns for 4 rows (rows 0-3, 4-7 ... 20-23),
*        sent after the rows they belong to. Row 24 isn't carried in T34, and a magazine's columns 32-39 are left out
*        if its carrier magazine (M+4) has pages of its own.
* Each header's control bits (erase, newsflash, serial mode...) are the ones most of the page's transmissions had.
*/
const HEADER_BYTES_BEFORE_TEXT = 8;   // A header's page number, subcode and control bits take the place of columns 0-7
const HAMMING_8_4_CODEWORDS = [0x15, 0x02, 0x49, 0x5E, 0x64, 0x73, 0x38, 0x2F, 0xD0, 0xC7, 0x8C, 0x9B, 0xA1, 0xB6, 0xFD, 0xEA];
const T34_COLUMNS = 32;
const T34_LAST_ROW = 23;
const EXTENSION_COLUMNS = 8;
const ROWS_PER_EXTENSION_PACKET = 4;
const EXTENSION_PACKET_FOR_GROUP = [1, 4, 8, 12, 16, 20];   // Extension packet number carrying rows 0-3, 4-7 ... 20-23

const hamming = value => HAMMING_8_4_CODEWORDS[value & 0x0F];

// & A character with its odd-parity bit set
function withOddParity(byteValue) {
    const character = byteValue & SEVEN_BIT_MASK;
    let bits = 0;
    for (let bit = 0; bit < 7; bit++) bits += (character >> bit) & 1;
    return bits % 2 === 0 ? character | 0x80 : character;
}

// & The 2 address bytes: magazine (0-7, magazine 8 is sent as 0) and row
const packetAddress = (magazine, rowNumber) => [hamming((magazine & 0x07) | ((rowNumber & 0x01) << 3)), hamming(rowNumber >> 1)];

// & The 8 header bytes: page units and tens, subcode with C4-C6, then C7-C10 and C11-C14
function headerControlBytes(pageNumber, subcodeText, flags) {
    const subcode = parseInt(subcodeText || "0000", 16) || 0;
    const has = controlBit => flags.includes(controlBit) ? 1 : 0;
    const bitsFrom = firstControlBit => [0, 1, 2, 3].reduce((nibble, bit) => nibble | (has(firstControlBit + bit) << bit), 0);
    return [
        parseInt(pageNumber[2], 16),
        parseInt(pageNumber[1], 16),
        subcode & 0x0F,
        ((subcode >> 4) & 0x07) | (has(4) << 3),
        (subcode >> 8) & 0x0F,
        ((subcode >> 12) & 0x03) | (has(5) << 2) | (has(6) << 3),
        bitsFrom(7),
        bitsFrom(11)
    ].map(hamming);
}

// & Columns of a row as packet bytes with parity; missing columns are spaces
const rowColumns = (rowBytes, firstColumn, lastColumn) => Array.from({ length: lastColumn - firstColumn + 1 },
    (_, index) => withOddParity(rowBytes?.[firstColumn + index] ?? SPACE));

// & The pages to write, as { number, subcode, flags, rows }
function pagesForCapture() {
    return editorState.pages.map(page => ({
        number: page.number,
        subcode: page.orderedByHand ? subcodeForPlace(page.orderPlace) : page.subcode ?? page.versions[page.baseVersionIndex ?? 0].subcode ?? "0000",
        flags: votedFlagsFor(page),
        rows: editorState.editedPageRows.get(pageKey(page)) ?? startingRowsFor(page)
    }));
}

const magazineOf = pageNumber => Number(pageNumber[0]) % 8;

// & Build a T42 file
function buildT42(pages) {
    const packets = [];
    for (const page of pages) {
        const magazine = magazineOf(page.number);
        packets.push([...packetAddress(magazine, 0), ...headerControlBytes(page.number, page.subcode, page.flags),
        ...rowColumns(page.rows[0], HEADER_BYTES_BEFORE_TEXT, COLUMN_COUNT - 1)]);
        for (let rowNumber = 1; rowNumber < ROW_COUNT; rowNumber++) {
            if (page.rows[rowNumber]) packets.push([...packetAddress(magazine, rowNumber), ...rowColumns(page.rows[rowNumber], 0, COLUMN_COUNT - 1)]);
        }
    }
    return { bytes: Uint8Array.from(packets.flat()), packetCount: packets.length, notes: [] };
}

// & Build a T34 file
function buildT34(pages) {
    // Magazines 0-3 carry columns 32-39 on magazine M+4, unless that magazine has pages of its own
    const magazinesWithPages = new Set(pages.map(page => magazineOf(page.number)));
    const carrierFor = magazine => magazine < 4 && !magazinesWithPages.has(magazine + 4) ? magazine + 4 : null;

    const packets = [];
    const notes = [];
    const magazinesWithoutCarrier = new Set();
    let droppedRow24 = 0;
    for (const page of pages) {
        const magazine = magazineOf(page.number);
        const carrier = carrierFor(magazine);
        const hasExtraColumns = page.rows.slice(0, T34_LAST_ROW + 1)
            .some(rowBytes => rowBytes?.slice(T34_COLUMNS).some(byteValue => (byteValue & SEVEN_BIT_MASK) !== SPACE));
        if (carrier === null && hasExtraColumns) magazinesWithoutCarrier.add(magazine || 8);
        if (page.rows[T34_LAST_ROW + 1]) droppedRow24++;

        packets.push([...packetAddress(magazine, 0), ...headerControlBytes(page.number, page.subcode, page.flags),
        ...rowColumns(page.rows[0], HEADER_BYTES_BEFORE_TEXT, T34_COLUMNS - 1)]);

        for (let group = 0; group < EXTENSION_PACKET_FOR_GROUP.length; group++) {
            const firstRow = group * ROWS_PER_EXTENSION_PACKET;
            const groupRows = Array.from({ length: ROWS_PER_EXTENSION_PACKET }, (_, index) => firstRow + index);
            for (const rowNumber of groupRows) {
                if (rowNumber > 0 && page.rows[rowNumber]) packets.push([...packetAddress(magazine, rowNumber), ...rowColumns(page.rows[rowNumber], 0, T34_COLUMNS - 1)]);
            }

            // Columns 32-39 of these 4 rows, after the rows themselves
            if (carrier !== null && groupRows.some(rowNumber => page.rows[rowNumber])) {
                packets.push([...packetAddress(carrier, EXTENSION_PACKET_FOR_GROUP[group]),
                ...groupRows.flatMap(rowNumber => rowColumns(page.rows[rowNumber], T34_COLUMNS, T34_COLUMNS + EXTENSION_COLUMNS - 1))]);
            }
        }
    }
    if (magazinesWithoutCarrier.size) {
        notes.push(`Columns 32-39 left out for magazine ${[...magazinesWithoutCarrier].join(", ")}, as its carrier magazine has pages of its own.`);
    }
    if (droppedRow24) notes.push(`Row 24 left out of ${droppedRow24} page(s), as T34 doesn't carry it.`);
    return { bytes: Uint8Array.from(packets.flat()), packetCount: packets.length, notes };
}

function exportAsCapture(format) {
    const pages = pagesForCapture();
    const { bytes, packetCount, notes } = format === "t34" ? buildT34(pages) : buildT42(pages);
    const baseName = editorState.sourceFileName.replace(/(\.session)?\.[^.]+$/, "");
    downloadFile(`${baseName}-final.${format}`, new Blob([bytes], { type: "application/octet-stream" }));
    announceStatus(`Exported ${pages.length} page(s) as ${format.toUpperCase()} (${packetCount} packets); `
        + `${editorState.removedPageKeys.size} removed page(s) left out.` + (notes.length ? ` ${notes.join(" ")}` : ""));
}


const SESSION_FORMAT = "editor-session";
const SESSION_VERSION = 1;

const rowToHex = rowBytes => rowBytes ? rowBytes.map(toHexString).join("") : null;
// * Rows are saved as hex text, but a row saved as a list of numbers is accepted too
const hexToRow = hexText => {
    if (!hexText) return null;
    if (Array.isArray(hexText)) return hexText.map(Number);
    return Array.from({ length: hexText.length / 2 }, (_, index) => parseInt(hexText.substr(index * 2, 2), 16));
};


// & Download everything needed to carry on later
function saveSession() {
    const selectedPage = getSelectedPage();
    const session = {
        format: SESSION_FORMAT,
        version: SESSION_VERSION,
        savedAt: new Date().toISOString(),
        sourceFileName: editorState.sourceFileName,
        splitTransmissions: Boolean(elements.splitOption?.checked),
        separateSubpages: elements.groupOption ? elements.groupOption.checked : true,
        selectedKey: selectedPage ? pageKey(selectedPage) : null,
        removedPageKeys: [...editorState.removedPageKeys],
        separatedTransmissions: [...editorState.separatedTransmissions],
        removalSteps: editorState.removalSteps,
        // Pages unscrambled in the editor, and how, so they can be scrambled again the same way after reopening (the later key, or letter-swap)
        unscrambledPages: Object.fromEntries(editorState.sportScreenSchemes),
        subpageOrder: Object.fromEntries(editorState.subpageOrder),
        editedPageRows: Object.fromEntries(
            [...editorState.editedPageRows].map(([key, rows]) => [key, rows.map(rowToHex)])),
        importedPages: Object.fromEntries(editorState.importedPages),
        rowsFromOtherSamples: Object.fromEntries(
            [...editorState.rowsFromOtherSamples].map(([key, rows]) => [key, Object.fromEntries(rows)])),
        unattributed: editorState.unattributed.map(({ magazine, headersBefore, headersAfter, version }) => ({
            magazine,
            headersBefore,
            headersAfter,
            version: { subcode: version.subcode, flags: version.flags ?? [], rows: version.rows.map(rowToHex), parityErrors: version.parityErrors ?? null, receivedAt: version.receivedAt }
        })),
        pages: editorState.decodedPages.map(page => ({
            number: page.number,
            subcode: page.subcode,
            versions: page.versions.map(version => ({
                subcode: version.subcode,
                flags: version.flags ?? [],
                rows: version.rows.map(rowToHex),
                parityErrors: version.parityErrors ?? null,
                receivedAt: version.receivedAt
            }))
        }))
    };

    const baseName = editorState.sourceFileName.replace(/(\.session)?\.[^.]+$/, "");
    downloadFile(`${baseName}.session.json`, new Blob([JSON.stringify(session)], { type: "application/json" }));
    editorState.hasUnsavedChanges = false;
    announceStatus(`Saved your work as ${baseName}.session.json. Open that file later to ccontinue working from where you previously stopped.`);
}


// & Re-attach saved edits
function reattachSavedEdits() {
    const currentKeys = new Set(editorState.pages.map(pageKey));
    const orphanKeys = [...editorState.editedPageRows.keys()].filter(key => !currentKeys.has(key));
    const endOfKey = key => key.slice(key.lastIndexOf("/") + 1);   // "all", or a transmission number

    // Entries with a damaged subcode (P146/0700) are now sorted in with their page's subpages
    const fromDamagedSubcode = key => parseInt(key.split("/")[1].split("~")[0], 16) > HIGHEST_USUAL_SUBCODE;

    const pairs = [];
    for (const key of orphanKeys.filter(key => !fromDamagedSubcode(key))) {
        const number = key.split("/")[0];
        const editedPage = { rows: editorState.editedPageRows.get(key) };
        for (const page of editorState.pages) {
            if (page.number !== number || String(page.transmission ?? "all") !== endOfKey(key)) continue;
            if (editorState.editedPageRows.has(pageKey(page))) continue;
            pairs.push({ key, page, difference: differenceRate(editedPage, { rows: startingRowsFor(page) }) ?? 1 });
        }
    }

    // Closest matches first; each old edit and each new entry is used once
    pairs.sort((first, second) => first.difference - second.difference);
    const movedKeys = new Set();
    const filledKeys = new Set();
    for (const { key, page } of pairs) {
        const newKey = pageKey(page);
        if (movedKeys.has(key) || filledKeys.has(newKey)) continue;
        editorState.editedPageRows.set(newKey, editorState.editedPageRows.get(key));
        editorState.editedPageRows.delete(key);
        movedKeys.add(key);
        filledKeys.add(newKey);
    }

    const pageNumbers = keys => [...new Set([...keys].map(key => `P${key.split("/")[0]}`))];
    return {
        movedNumbers: pageNumbers(movedKeys),
        unplacedNumbers: pageNumbers(orphanKeys.filter(key => !movedKeys.has(key)))
    };
}


// & Put a saved session back exactly as it was
async function restoreSession(session, onProgress) {
    if (session.version > SESSION_VERSION) {
        throw new Error("This session was saved by a newer version of the editor.");
    }

    const pages = session.pages.map(page => ({
        number: page.number,
        subcode: page.subcode,
        versions: page.versions.map(version => ({
            subcode: version.subcode,
            flags: version.flags ?? [],
            rows: version.rows.map(hexToRow),
            parityErrors: version.parityErrors ?? undefined,
            receivedAt: version.receivedAt
        }))
    }));

    if (elements.splitOption) elements.splitOption.checked = Boolean(session.splitTransmissions);

    // Work saved before subpages were separated used the combined pages, so keep them combined
    if (elements.groupOption) elements.groupOption.checked = session.separateSubpages ?? false;
    editorState.sourceFileName = session.sourceFileName || "session";

    // Clears the old state and shows the first page
    const unattributed = (session.unattributed ?? []).map(copy => ({
        ...copy,
        version: { ...copy.version, rows: copy.version.rows.map(hexToRow), parityErrors: copy.version.parityErrors ?? undefined }
    }));
    await loadPages(pages, { separatedTransmissions: session.separatedTransmissions ?? [], unattributed, onProgress });

    // Work saved with the first version of hand-set subpage order can hold keys like "120/0001~3/all" for an entry whose key is
    // "120/0001/all" (putting subpages in order changed the key of entries told apart by their subcode). Put those back
    const fixKey = keyFixerForEarlierSubpageOrder();
    session.removedPageKeys = session.removedPageKeys?.map(fixKey);
    session.selectedKey = session.selectedKey && fixKey(session.selectedKey);
    for (const field of ["unscrambledPages", "importedPages", "rowsFromOtherSamples", "editedPageRows"]) {
        if (session[field]) session[field] = Object.fromEntries(Object.entries(session[field]).map(([key, value]) => [fixKey(key), value]));
    }
    if (session.subpageOrder) {
        session.subpageOrder = Object.fromEntries(Object.entries(session.subpageOrder).map(([number, keys]) => [number, keys.map(fixKey)]));
    }

    session.removedPageKeys?.forEach(key => editorState.removedPageKeys.add(key));
    Object.entries(session.unscrambledPages ?? {}).forEach(([key, how]) => editorState.sportScreenSchemes.set(key, how));
    Object.entries(session.subpageOrder ?? {}).forEach(([number, keys]) => editorState.subpageOrder.set(number, keys));
    Object.entries(session.importedPages ?? {}).forEach(([key, source]) => editorState.importedPages.set(key, source));
    Object.entries(session.rowsFromOtherSamples ?? {}).forEach(([key, rows]) => {
        editorState.rowsFromOtherSamples.set(key, new Map(Object.entries(rows).map(([rowNumber, source]) => [Number(rowNumber), source])));
    });

    // Older saved work has no steps. Treat everything it removed as one step
    editorState.removalSteps = session.removalSteps
        ?? (editorState.removedPageKeys.size ? [[...editorState.removedPageKeys]] : []);
    Object.entries(session.editedPageRows ?? {}).forEach(([key, rows]) =>
        editorState.editedPageRows.set(key, rows.map(hexToRow)));

    editorState.pages = buildPageList();
    const { movedNumbers, unplacedNumbers } = reattachSavedEdits();

    const selectedIndex = editorState.pages.findIndex(page => pageKey(page) === session.selectedKey);
    selectPage(Math.max(0, selectedIndex));

    // Save again to keep the moved edits in plave
    editorState.hasUnsavedChanges = movedNumbers.length > 0;

    const savedDate = new Date(session.savedAt).toLocaleString();
    let summary = `Restored your work from ${savedDate}: ${editorState.editedPageRows.size} edited page(s), ${editorState.removedPageKeys.size} removed.`;
    if (movedNumbers.length > 0) {
        summary += ` Subpages are now sorted differently in ${movedNumbers.join(", ")}; your edits there were moved to the matching subpage. Checking them is advised.`;
    }
    if (unplacedNumbers.length > 0) {
        summary += ` Some edits in ${unplacedNumbers.join(", ")} matched no remaining entry and are not shown (these edits are kept in the session file).`;
    }
    announceStatus(summary);
}


// Menu action buttons

// ! Import a page from another sample
/*
* Another capture of the same service may have a page that's damaged in this one. Once it's cleaned up there and saved as a session,
* its page can be imported here: rows 1-24 replace this page's (the header row stays, as it holds this broadcast's page number, time and date).
* It can be undone, and the JSON export lists the page's "importedFrom", so the archive shows it wasn't rebuilt from its own broadcast.
* A session's edited pages are used as edited; its other pages are sorted and voted as when it's opened. A JSON export's pages are used as exported.
*/

// & The import file's entries with this page's number
function importEntriesFor(page) {
    if (!editorState.importSource || !page) return [];
    return editorState.importSource.entries.filter(entry => entry.number === page.number);
}

// & e.g. "1990-03-06_KOIN_Electra.session.json, P114 subpage 1"
function importEntryLabel(entry) {
    let label = `P${entry.number}`;
    if (entry.subcode && entry.subcode !== "0000") label += `/${entry.subcode}`;
    if (entry.subpage) label += ` subpage ${entry.subpage}`;
    if (entry.transmission) label += ` #${entry.transmission}`;
    return label;
}

// & Turn a session or JSON export into a list of finished pages
function importEntriesFromFile(data) {
    // JSON export: its pages are already finished
    if (data.format !== SESSION_FORMAT) {
        if (!Array.isArray(data.pages)) throw new Error("This isn't a saved session or a JSON export from the editor.");
        return data.pages.filter(page => Array.isArray(page.rows)).map(page => ({
            number: String(page.page),
            subcode: page.subcode ?? "",
            subpage: page.subpage,
            transmission: page.transmission,
            rows: page.rows.map(rowBytes => rowBytes ? rowBytes.slice() : null),
            edited: Boolean(page.edited)
        }));
    }

    // Session: sort out its pages and vote as when it's opened, then use its edited pages where there are any
    const pages = data.pages.map(page => ({
        number: page.number,
        subcode: page.subcode,
        versions: page.versions.map(version => ({
            subcode: version.subcode,
            flags: version.flags ?? [],
            rows: version.rows.map(hexToRow),
            parityErrors: version.parityErrors ?? undefined,
            receivedAt: version.receivedAt
        }))
    }));
    pages.forEach(page => page.versions.forEach((version, versionIndex) => { version.transmissionNumber = versionIndex + 1; }));
    const editedRows = data.editedPageRows ?? {};

    return sortOutSubpages(pages).map(page => {
        const edited = editedRows[pageKey(page)];
        return {
            number: page.number,
            subcode: page.subcode,
            subpage: page.subpage,
            rows: edited ? edited.map(hexToRow) : buildFinalPageFromVersions(page.versions),
            edited: Boolean(edited)
        };
    });
}

// & Choose the session to import from
const importFileInput = Object.assign(document.createElement("input"), { type: "file", accept: ".json", hidden: true });
document.body.append(importFileInput);

importFileInput.addEventListener("change", async event => {
    const chosenFile = event.target.files[0];
    if (!chosenFile) return;
    event.target.value = "";

    let entries;
    try {
        entries = importEntriesFromFile(JSON.parse(await chosenFile.text()));
    } catch (error) {
        announceStatus(`Couldn't read ${chosenFile.name}: ${error.message}`);
        return;
    }
    if (!entries.length) {
        announceStatus(`No pages found in ${chosenFile.name}.`);
        return;
    }

    editorState.importSource = { fileName: chosenFile.name, entries };
    renderImportBar();
    const matching = importEntriesFor(getSelectedPage());
    announceStatus(`Ready to import from ${chosenFile.name} (${entries.filter(entry => entry.edited).length} edited page(s)). `
        + (matching.length
            ? `Pick its copy of P${getSelectedPage().number} and choose Import page.`
            : `It has no P${getSelectedPage().number}; pick a page it has.`));
});

// & Replace this page's rows 1-24 with the chosen page from the session
function importChosenPage() {
    const entry = importEntriesFor(getSelectedPage())[Number(importSelect.value)];
    if (!entry) {
        announceStatus("Choose a session to import from first, and a page it has.");
        return;
    }

    saveUndoStep();
    editorState.undoHistory.at(-1).importedBefore = editorState.importedPages.get(pageKey(getSelectedPage())) ?? null;
    for (let rowNumber = 1; rowNumber < ROW_COUNT; rowNumber++) {
        editorState.finalPageRows[rowNumber] = entry.rows[rowNumber] ? entry.rows[rowNumber].slice() : null;
    }
    const source = `${editorState.importSource.fileName}, ${importEntryLabel(entry)}`;
    editorState.importedPages.set(pageKey(getSelectedPage()), source);
    renderEverything();
    announceStatus(`Imported rows 1-24 from ${source}. The header row is this sample's own. Undo puts the page back.`);
}

function closeImportSource() {
    editorState.importSource = null;
    renderImportBar();
    announceStatus("Closed the session to import from. Imported pages stay.");
}

// & Bar above the version thumbnails: choose a session, pick its copy of this page, import
const importBar = document.createElement("div");
importBar.className = "d-flex flex-wrap align-items-center gap-2 mb-2";
importBar.innerHTML = `
    <button type="button" class="btn btn-sm btn-outline-secondary" data-action="choose-import-session">Import page from session…</button>
    <select class="form-select form-select-sm w-auto" aria-label="Page to import" hidden></select>
    <button type="button" class="btn btn-sm btn-primary" data-action="import-page" hidden>Import page</button>
    <span class="small"></span>
    <button type="button" class="btn btn-sm btn-outline-secondary" data-action="close-import-session" hidden>Close session</button>
    <figure class="w-100 mb-0" hidden>
        <canvas style="width: 100%; max-width: 480px; height: auto; image-rendering: pixelated;"></canvas>
        <figcaption class="small"></figcaption>
        <pre class="visually-hidden"></pre>
    </figure>
`;
const importSelect = importBar.querySelector("select");
const importPreview = importBar.querySelector("figure");
elements.versionStrip.before(importBar);
importSelect.addEventListener("change", renderImportPreview);

// & Show the page that would be imported, with this sample's header row, as it will look after importing
function renderImportPreview() {
    const entry = importEntriesFor(getSelectedPage())[Number(importSelect.value)];
    importPreview.hidden = !entry;
    if (!entry) return;
    const previewRows = [editorState.finalPageRows[0], ...entry.rows.slice(1)];
    drawPage(importPreview.querySelector("canvas"), previewRows, { ...getDisplayOptions(), highlightMissingRows: false });
    importPreview.querySelector("figcaption").textContent =
        `Preview: ${importEntryLabel(entry)}${entry.edited ? " (edited)" : ""} from ${editorState.importSource.fileName}, with this sample's header row`;
    importPreview.querySelector("pre").textContent = pageToScreenReaderText(previewRows);
}

function renderImportBar() {
    const source = editorState.importSource;
    const entries = source ? importEntriesFor(getSelectedPage()) : [];
    const note = importBar.querySelector("span");
    const importButton = importBar.querySelector('[data-action="import-page"]');
    importBar.querySelector('[data-action="choose-import-session"]').textContent = source ? "Choose another session…" : "Import page from session…";
    importBar.querySelector('[data-action="close-import-session"]').hidden = !source;
    importSelect.hidden = importButton.hidden = entries.length === 0;
    note.textContent = !source ? "" : entries.length ? `from ${source.fileName}` : `${source.fileName} has no P${getSelectedPage()?.number}`;

    // Offer the same subpage as this one first
    const page = getSelectedPage();
    const previous = importSelect.value;
    importSelect.innerHTML = "";
    entries.forEach((entry, entryIndex) => {
        const option = document.createElement("option");
        option.value = entryIndex;
        option.textContent = `${importEntryLabel(entry)}${entry.edited ? " (edited)" : ""}`;
        importSelect.append(option);
    });
    const sameSubpage = entries.findIndex(entry => (entry.subpage ?? null) === (page?.subpage ?? null));
    const key = page ? pageKey(page) : "";
    importSelect.value = entries[previous] && importSelect.dataset.key === key ? previous : String(Math.max(0, sameSubpage));
    importSelect.dataset.key = key;
    renderImportPreview();
}

const menuActions = {
    "open": () => {
        if (editorState.hasUnsavedChanges
            && !window.confirm("You have unsaved changes. Opening another file will replace them. Continue?")) return;
        elements.fileInput.click();
    },
    "save-session": saveSession,
    "export-all-json": exportAllPagesAsJSON,
    "export-t42": () => exportAsCapture("t42"),
    "export-t34": () => exportAsCapture("t34"),
    "export-png": exportCurrentPageAsPNG,
    "export-all-png": exportAllPagesAsPNG,
    "rebuild": () => selectPage(editorState.selectedPageIndex, { startOver: true }),
    "remove-page": removeSelectedPage,
    "remove-checked": removeCheckedPages,
    "separate-transmission": separateTransmission,
    "rejoin-transmission": rejoinTransmission,
    "restore-pages": restoreLastRemoval,
    "restore-all-pages": restoreAllRemovedPages,
    "fill-missing": fillMissingRowsFromComparedVersion,
    "unscramble-sportscreen": toggleSportScreenScrambling,
    "copy": copyLatestSelection,
    "paste-cursor": () => pasteClipboard(editorState.cursor.column, editorState.cursor.row),
    "paste-same": pasteAtOriginalPosition,
    "undo": undoLastChange,
    "update-hex": applyHexFromInspector,
    "choose-import-session": () => importFileInput.click(),
    "import-page": importChosenPage,
    "close-import-session": closeImportSource
};


// Arrow key event handler
const ARROW_KEY_STEPS = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1]
};

const isShortcut = (event, letter) => (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === letter


// & Convert mouse position on page canvas to character cell
function getCellFromPointer(canvas, pointerEvent) {
    const canvasBounds = canvas.getBoundingClientRect();

    // This is 0 when the canvas has now row numbers
    const pageWidth = canvas.pageWidth ?? canvas.width;
    const pageHeight = canvas.pageHeight ?? canvas.height;
    const gutterWidth = pageWidth - PAGE_WIDTH;

    // Convert from screen pixels (the canvas is scaled by CSS) to canvas pixels
    const canvasX = (pointerEvent.clientX - canvasBounds.left) / canvasBounds.width * pageWidth;
    const canvasY = (pointerEvent.clientY - canvasBounds.top) / canvasBounds.height * pageHeight;

    return {
        column: clampColumn(Math.floor((canvasX - gutterWidth) / CELL_WIDTH)),
        row: clampRow(Math.floor(canvasY / CELL_HEIGHT))
    };
}


// & Convert typed key to a teletext byte or null
function byteForTypedCharacter(typedCharacter) {
    const substitution = Object.entries(ENGLISH_CHARACTER_SUBS).find(([, character]) => character === typedCharacter);
    const byteValue = substitution ? Number(substitution[0]) : typedCharacter.charCodeAt(0);
    return byteValue >= FIRST_PRINTABLE_BYTE && byteValue <= LAST_BYTE ? byteValue : null;
}


// Menus, toolbar buttons, and theme
document.addEventListener("click", event => {
    const actionElement = event.target.closest("[data-action]");

    if (actionElement) {
        const actionName = actionElement.dataset.action;
        const pageIsLoaded = editorState.selectedPageIndex >= 0;
        if (menuActions[actionName] && (pageIsLoaded || actionName === "open")) menuActions[actionName]();
    }
});

// Version of t42-decoder.js this editor was made for
const EXPECTED_DECODER_VERSION = 3;

// ! Progress bar while opening a file
// * Decoding the packets fills the first part of the bar and sorting out subpages the rest. A session has no decoding, so its bar starts there
const DECODE_SHARE_OF_PROGRESS = 0.5;

const progressBox = document.createElement("div");
progressBox.className = "my-2";
progressBox.hidden = true;
progressBox.innerHTML = `
    <div class="small mb-1" aria-hidden="true"></div>
    <div class="progress" role="progressbar" aria-label="Opening file" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" style="height: 1.25rem;">
        <div class="progress-bar" style="width: 0%">0%</div>
    </div>
`;
elements.statusBar.after(progressBox);

// & Show the bar at a share (0 to 1) with what's happening, e.g. "Decoding packets: 42%"
function showProgress(stage, share) {
    const percent = Math.max(0, Math.min(100, Math.round(share * 100)));
    progressBox.hidden = false;
    progressBox.querySelector(".small").textContent = `${stage}: ${percent}%`;
    const bar = progressBox.querySelector(".progress");
    bar.setAttribute("aria-valuenow", percent);
    bar.setAttribute("aria-valuetext", `${stage}, ${percent}%`);
    const fill = progressBox.querySelector(".progress-bar");
    fill.style.width = `${percent}%`;
    fill.textContent = `${percent}%`;
}

function hideProgress() {
    progressBox.hidden = true;
}

// The open dialog offers T34 captures too
{
    const accepted = (elements.fileInput.accept || ".t42,.json").split(",").map(type => type.trim()).filter(Boolean);
    if (!accepted.includes(".t34")) elements.fileInput.accept = [".t34", ...accepted].join(",");
}

elements.fileInput.addEventListener("change", async event => {
    const chosenFile = event.target.files[0];
    if (!chosenFile) return;
    event.target.value = "";

    // Opening a second file while one is still loading would mix the two up
    if (editorState.isLoading) {
        announceStatus(`Still opening ${editorState.loadingFileName}. Wait for it to finish, then open ${chosenFile.name}.`);
        return;
    }
    editorState.isLoading = true;
    editorState.loadingFileName = chosenFile.name;
    announceStatus(`Reading ${chosenFile.name}...`);

    // The decoder is a separate script; an older copy still works but misses newer fixes
    if (typeof T42_DECODER_VERSION === "undefined" || T42_DECODER_VERSION < EXPECTED_DECODER_VERSION) {
        console.warn("teletext editor: t42-decoder.js is out of date. Replace it with the copy that came with this editor.");
        editorState.decoderIsOutdated = true;
    }
    showProgress("Reading the file", 0);

    let decoded;

    try {
        try {
            const fileBytes = new Uint8Array(await chosenFile.arrayBuffer());
            decoded = await CaptureDecoder.loadFile(chosenFile.name.toLowerCase(), fileBytes,
                share => showProgress("Decoding packets", share * DECODE_SHARE_OF_PROGRESS));
        } catch (error) {
            announceStatus(`Couldn't open ${chosenFile.name}: ${error.message}`);
            return;
        }

        // Decoding is the first part of the bar; sorting out subpages is the rest
        const sortingProgress = share => showProgress("Sorting out subpages", DECODE_SHARE_OF_PROGRESS + share * (1 - DECODE_SHARE_OF_PROGRESS));

        if (decoded.session) {
            try {
                await restoreSession(decoded.session, sortingProgress);
            } catch (error) {
                announceStatus(`Couldn't restore ${chosenFile.name}: ${error.message}`);
            }
            return;
        }

        if (!decoded.pages?.length) {
            announceStatus(`No teletext pages found in ${chosenFile.name}.`);
            return;
        }

        editorState.sourceFileName = chosenFile.name;
        if (elements.groupOption) elements.groupOption.checked = true;
        try {
            await loadPages(decoded.pages, { unattributed: decoded.unattributed ?? [], onProgress: sortingProgress });
        } catch (error) {
            announceStatus(`Couldn't sort out the pages in ${chosenFile.name}: ${error.message}`);
            return;
        }
    } finally {
        editorState.isLoading = false;
        hideProgress();
    }

    const versionCount = decoded.pages.reduce((total, page) => total + page.versions.length, 0);
    let summary = `Loaded ${decoded.pages.length} page(s), ${versionCount} transmitted version(s) from ${chosenFile.name}.`

    const separatedNumbers = [...new Set(editorState.groupedPages.filter(page => page.subpage && !page.sharedAcross).map(page => `P${page.number}`))];
    const mergedCount = editorState.decodedPages.length
        - new Set(editorState.groupedPages.map(page => `${page.number}/${page.subcode}`)).size;
    if (mergedCount > 0) summary += ` Merged ${mergedCount} damaged subcode(s) back into their pages.`;
    if (separatedNumbers.length > 0) {
        summary += ` Separated subpages sharing a subcode in ${separatedNumbers.length} page(s)`
            + (separatedNumbers.length <= 8 ? ` (${separatedNumbers.join(", ")}).` : ".");
    }

    const sharedEntries = editorState.groupedPages.filter(page => page.sharedAcross);
    if (sharedEntries.length > 0) {
        const sharedNumbers = sharedEntries.map(page => `P${page.number}`);
        summary += ` Found a page sent under ${sharedNumbers.length} page numbers at once (${sharedNumbers[0]}–${sharedNumbers[sharedNumbers.length - 1]}),`
            + " such as a test page during a service breakdown, and gave it its own subpage on each.";
    }

    if (decoded.stats) {
        const { damagedAddresses, damagedHeaders, parityErrors, rowsAfterMissedHeader } = decoded.stats;
        summary += ` Skipped ${damagedAddresses} damaged packet(s) and ${damagedHeaders} damaged header(s); ${parityErrors} byte(s) failed the parity check.`;
        if (rowsAfterMissedHeader) summary += ` Left out ${rowsAfterMissedHeader} row(s) that arrived after a missed header (they belong to the next page).`;
    }
    // What the T34 decoder did, e.g. magazine 4's "row 20" packets or the 1993 last-byte repair
    if (decoded.conversionMessages?.length) summary += ` From T34: ${decoded.conversionMessages.join(" ")}`;
    if (editorState.decoderIsOutdated) {
        summary += " Note: t42-decoder.js is out of date, so some fixes are missing. Replace it with the copy that came with this editor.";
    }
    announceStatus(summary);
});

// Warn before leaving the page with unsaved work
window.addEventListener("beforeunload", event => {
    if (!editorState.hasUnsavedChanges) return;
    event.preventDefault();
    event.returnValue = "";   // older browsers need this to show the prompt
});

elements.pageFilter.addEventListener("input", renderPageList);
elements.highlightMissingOptions.addEventListener("change", renderEverything);
elements.revealOption.addEventListener("change", renderEverything);
elements.controlCodesOption.addEventListener("change", renderEverything);
elements.subpagePlaceInput.addEventListener("change", () => {
    const place = Number(elements.subpagePlaceInput.value);
    if (Number.isFinite(place) && place >= 1) moveSubpageTo(place);
});
getElement("subpageOrderReset")?.addEventListener("click", resetSubpageOrder);
elements.spellingOption?.addEventListener("change", () => { if (editorState.selectedPageIndex >= 0) renderPageViews(); });

// Either switch rebuilds the page list and stays on the same page number
function rebuildPageListKeepingNumber() {
    const currentNumber = getSelectedPage()?.number;
    editorState.checkedPageKeys.clear();   // ticks belong to the old list
    editorState.lastCheckedIndex = null;
    editorState.pages = buildPageList();
    const sameNumberIndex = editorState.pages.findIndex(page => page.number === currentNumber);
    selectPage(Math.max(0, sameNumberIndex));
}
elements.splitOption?.addEventListener("change", rebuildPageListKeepingNumber);
elements.groupOption?.addEventListener("change", rebuildPageListKeepingNumber);

document.querySelectorAll('input[name="cmSet"]').forEach(radio => radio.addEventListener("change", renderCharacterMap));


// The editing windows are drawn at the size they're shown, so draw them again when that changes (the window is resized, or zoomed)
if (typeof ResizeObserver === "function") {
    let lastSizes = "";
    const resizeObserver = new ResizeObserver(entries => {
        entries.forEach(entry => { entry.target.displayedWidth = entry.borderBoxSize?.[0]?.inlineSize ?? entry.target.getBoundingClientRect().width; });
        const sizes = [elements.finalCanvas, elements.comparedCanvas].map(canvas => canvas.displayedWidth).join() + `@${window.devicePixelRatio}`;
        if (sizes === lastSizes) return;
        lastSizes = sizes;
        if (editorState.selectedPageIndex >= 0) renderPageViews();
    });
    resizeObserver.observe(elements.finalCanvas);
    resizeObserver.observe(elements.comparedCanvas);
}

// Say what the code under the pointer does, in either window
trackHoveredCell("final", elements.finalCanvas);
trackHoveredCell("compared", elements.comparedCanvas);

// Final rendered page with cursor and editing abilities. A click puts the cursor there and dragging selects characters to copy (the cursor stays where the drag began)
let isDraggingFinalSelection = false;

elements.finalCanvas.addEventListener("pointerdown", event => {
    if (editorState.selectedPageIndex < 0) return;
    const cell = getCellFromPointer(elements.finalCanvas, event);
    editorState.cursor = cell;
    editorState.finalSelection = null;
    isDraggingFinalSelection = true;
    elements.finalCanvas.setPointerCapture(event.pointerId);
    elements.finalCanvas.focus();
    moveCursor(0, 0);
    event.preventDefault();
});

elements.finalCanvas.addEventListener("pointermove", event => {
    if (!isDraggingFinalSelection) return;
    const cell = getCellFromPointer(elements.finalCanvas, event);
    const current = editorState.finalSelection;
    if (!current && cell.column === editorState.cursor.column && cell.row === editorState.cursor.row) return;
    if (current && cell.column === current.endColumn && cell.row === current.endRow) return;

    editorState.finalSelection = { ...(current ?? singleCellSelection(editorState.cursor.column, editorState.cursor.row)), endColumn: cell.column, endRow: cell.row };
    editorState.lastSelected = "final";
    renderPageViews();
});

elements.finalCanvas.addEventListener("pointerup", () => { isDraggingFinalSelection = false; });

// Create keyboard shortcuts
elements.finalCanvas.addEventListener("keydown", event => {
    if (editorState.selectedPageIndex < 0) return;

    // CTRL/CMD + C - Copy the characters selected on the final page
    if (isShortcut(event, "c")) {
        copyFinalSelection();
        event.preventDefault();
        return;
    }

    // CTRL/CMD + A - Select the whole final page
    if (isShortcut(event, "a")) {
        editorState.finalSelection = { anchorColumn: 0, anchorRow: 0, endColumn: COLUMN_COUNT - 1, endRow: ROW_COUNT - 1 };
        editorState.lastSelected = "final";
        renderPageViews();
        event.preventDefault();
        return;
    }

    // SHIFT + arrow keys - Select from the cursor
    if (event.shiftKey && ARROW_KEY_STEPS[event.key]) {
        const [columnStep, rowStep] = ARROW_KEY_STEPS[event.key];
        const current = editorState.finalSelection ?? singleCellSelection(editorState.cursor.column, editorState.cursor.row);
        editorState.finalSelection = {
            ...current,
            endColumn: clampColumn(current.endColumn + columnStep),
            endRow: clampRow(current.endRow + rowStep)
        };
        editorState.lastSelected = "final";
        const bounds = getSelectionBounds(editorState.finalSelection);
        announceStatus(`Selected rows ${bounds.top}-${bounds.bottom}, columns ${bounds.left}-${bounds.right} of the final page.`);
        renderPageViews();
        event.preventDefault();
        return;
    }

    // CTRL/CMD + V - Paste
    if (isShortcut(event, "v")) {
        if (event.shiftKey) pasteAtOriginalPosition();
        else pasteClipboard(editorState.cursor.column, editorState.cursor.row);
        event.preventDefault();
        return;
    }

    // CTRL/CMD + Z - Undo
    if (isShortcut(event, "z")) {
        undoLastChange();
        event.preventDefault();
        return;
    }

    // Escape clears the selection and hides the paste outline
    if (event.key === "Escape") {
        editorState.finalSelection = null;
        editorState.showPastePreview = false;
        renderPageViews();
        return;
    }

    if (event.ctrlKey || event.metaKey) return;

    // Any other key edits at the cursor, so the selection goes
    if (editorState.finalSelection && !["Shift", "Alt", "Meta", "Control"].includes(event.key)) {
        editorState.finalSelection = null;
        renderPageViews();
    }


    // Moving cursor with arrow keys
    if (ARROW_KEY_STEPS[event.key]) {
        moveCursor(...ARROW_KEY_STEPS[event.key]);
        event.preventDefault();
        return;
    }


    // Delete character before cursor when the "backspace" ("delete" on Mac) key is pressed
    if (event.key === "Backspace") {
        eraseBeforeCursor();
        event.preventDefault();
        return;
    }


    // Write characters as they are typed
    if (event.key.length === 1) {
        const byteValue = byteForTypedCharacter(event.key);

        if (byteValue !== null) {
            typeCharacterAtCursor(byteValue);
            event.preventDefault();
        }
    }
});


// Select characters in compared version with mouse or keyboard
let isDraggingSelection = false;

elements.comparedCanvas.addEventListener("pointerdown", event => {
    if (editorState.selectedPageIndex < 0) return;
    const cell = getCellFromPointer(elements.comparedCanvas, event);
    editorState.selection = singleCellSelection(cell.column, cell.row);
    editorState.lastSelected = "compared";
    isDraggingSelection = true;
    elements.comparedCanvas.setPointerCapture(event.pointerId);
    elements.comparedCanvas.focus();
    renderPageViews();
    event.preventDefault();
});


// Select characters when when dragging mouse pointer
elements.comparedCanvas.addEventListener("pointermove", event => {
    if (!isDraggingSelection) return;
    const cell = getCellFromPointer(elements.comparedCanvas, event);
    const selection = editorState.selection;

    if (cell.column !== selection.endColumn || cell.row !== selection.endRow) {
        selection.endColumn = cell.column;
        selection.endRow = cell.row;
        renderPageViews();
    }
});


// Release everything when pointer is released
elements.comparedCanvas.addEventListener("pointerup", () => { isDraggingSelection = false });


// Double-click copies the selection and jumps to the final page
elements.comparedCanvas.addEventListener("dblclick", () => {
    copySelection();
    elements.finalCanvas.focus()
});


elements.comparedCanvas.addEventListener("keydown", event => {
    if (editorState.selectedPageIndex < 0) return;

    // CTRL/CMD + C - Copy
    if (isShortcut(event, "c")) {
        copySelection();
        event.preventDefault();
        return
    }

    // CTRL/CMD + A - Select all on page
    if (isShortcut(event, "a")) {
        editorState.selection = { anchorColumn: 0, anchorRow: 0, endColumn: COLUMN_COUNT - 1, endRow: ROW_COUNT - 1 };
        renderPageViews();
        event.preventDefault();
        return;
    }


    // "Escape" ("Delete" on macOS) key - Clears the selection
    if (event.key === "Escape") {
        editorState.selection = null;
        renderPageViews();
        return;
    }

    if (!ARROW_KEY_STEPS[event.key]) return;


    // Arrow keys move the selection. Using SHIFT + arrow keys will extend it
    const [columnStep, rowStep] = ARROW_KEY_STEPS[event.key];
    const currentSelection = editorState.selection ?? singleCellSelection(0, 0);
    const newColumn = clampColumn(currentSelection.endColumn + columnStep);
    const newRow = clampRow(currentSelection.endRow + rowStep);
    editorState.selection = event.shiftKey
        ? { ...currentSelection, endColumn: newColumn, endRow: newRow }
        : singleCellSelection(newColumn, newRow);

    const bounds = getSelectionBounds(editorState.selection);
    const rowRange = bounds.bottom > bounds.top ? `${bounds.top}-${bounds.bottom}` : `${bounds.top}`;
    const columnRange = bounds.right > bounds.left ? `${bounds.left}-${bounds.right}` : `${bounds.left}`;
    announceStatus(`Selected row ${rowRange}, column ${columnRange}.`);
    renderPageViews();
    event.preventDefault();
});

fitViewerFontToCell();
renderCharacterMap();
renderColorCodeButtons();
showEmptyEditor();

// A copy made earlier (in another tab, or before a reload) is ready to paste
takeNewerSharedClipboard();

// Once the web font has loaded, measure it again and redraw
document.fonts?.load(VIEWER_FONT).then(() => {
    fitViewerFontToCell();
    crispTextCache.clear();   // characters drawn before it loaded used a fallback font
    renderCharacterMap();
    renderEverything();
}).catch(() => { });

// Control code labels made before Open Sans loaded used a fallback font, so make them again once it has
document.fonts?.load(CONTROL_CODE_FONT).then(() => {
    crispTextCache.clear();
    renderEverything();
}).catch(() => { });
announceStatus("Open a T42 file or saved work (Session JSON) to start.");