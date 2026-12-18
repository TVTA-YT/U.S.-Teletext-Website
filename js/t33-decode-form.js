(() => {
    "use strict";

    const PNG_WIDTH = 1536;
    const PNG_HEIGHT = 1152;
    const PREVIEW_COUNT = 12;

    const FORMAT_HINTS = {
        png: "One picture per page.",
        svg: 'Plays the page as it was drawn, then keeps it blinking. Opens in any web browser.',
        "svg-still": "The finished page as vectors, the same picture as the PNG.",
    };

    // Upload-ready ZIP: each format and the folder it goes in
    const BUNDLE_FOLDERS = { png: "PNG", "svg-still": "SVG" };

    const byID = (id) => document.getElementById(id);
    const drop = byID("drop");
    const fileInput = byID("fileInput");
    const fileList = byID("fileList");
    const gridSelect = byID("grid");
    const fontSelect = byID("font");
    const fontCredit = byID("fontCredit");
    const formatSelect = byID("format");
    const formatHint = byID("formatHint");
    const paceSelect = byID("pace");
    const paceField = byID("paceField");
    const saveBundleButton = byID("saveBundle");
    const saveFolderButton = byID("saveFolder");
    const saveZipButton = byID("saveZip");
    const folderHint = byID("folderHint");
    const progress = byID("progress");
    const progressBar = progress.querySelector(".progress-bar");
    const status = byID("status");
    const preview = byID("preview");

    // & Format hint, and the drawing pace only matters for animated SVGs
    const showFormat = () => {
        formatHint.textContent = FORMAT_HINTS[formatSelect.value];
        paceField.hidden = formatSelect.value !== "svg";
    };
    formatSelect.addEventListener("change", showFormat);
    showFormat();

    let files = [];
    let busy = false;
    const canPickFolder = typeof window.showDirectoryPicker === "function";

    // Fonts from "naplps-decoder-fonts.js"
    const decoderFonts = NABTS.decoderFonts();
    for (const [id, set] of Object.entries(decoderFonts)) fontSelect.append(new Option(set.label, id));

    const showCredit = () => {
        const set = decoderFonts[fontSelect.value];
        fontCredit.textContent = set ? `${set.credit} Drawn for ${set.grid[0]} × ${set.grid[1]}.` : "Public domain.";
    };
    fontSelect.addEventListener("change", showCredit);
    showCredit();

    folderHint.textContent = canPickFolder
        ? "Images in the format chosen above. Saving into a folder writes a subfolder of images per file. This option works in every browser."
        : "Images in the format chosen above. This browser can't save into a folder directly, so use \"Download as ZIP\" (Chrome and Edge can do both).";
    if (!canPickFolder) saveFolderButton.hidden = true;

    // Status line: "ok" = green, "bad" = red, otherwise muted
    const STATUS_CLASSES = { ok: "text-success", bad: "text-danger", "": "text-info" };
    const setStatus = (text, kind = "") => {
        status.textContent = text;
        status.className = `mt-2 mb-0 ${STATUS_CLASSES[kind]}`;
    };

    const setProgress = (done, total) => {
        const percent = total ? Math.round((done / total) * 100) : 0;
        progress.setAttribute("aria-valuenow", String(percent));
        progressBar.style.width = `${percent}%`;
    };

    const formatSize = (bytes) => (bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} kB`);

    const refreshButtons = () => {
        saveBundleButton.disabled = busy || !files.length;
        saveFolderButton.disabled = busy || !files.length;
        saveZipButton.disabled = busy || !files.length;
        fileInput.disabled = busy;
        gridSelect.disabled = fontSelect.disabled = formatSelect.disabled = paceSelect.disabled = busy;
    };

    /* CHOOSING FILES */

    const takeFiles = (list) => {
        files = [...list].filter((file) => /\.t33$/i.test(file.name));

        fileList.replaceChildren(
            ...files.map((file) => {
                const item = document.createElement("li");
                item.className = "list-group-item d-flex justify-content-between gap-3";

                const name = document.createElement("span");
                name.className = "text-break";
                name.textContent = file.name;

                const size = document.createElement("span");
                size.className = "text-info text-nowrap";
                size.textContent = formatSize(file.size);

                item.append(name, size);
                return item;
            }),
        );

        setStatus(
            files.length ? `${files.length} file${files.length === 1 ? "" : "s"} ready.` : "No .t33 files were chosen.",
            files.length ? "" : "bad",
        );
        refreshButtons();
    };

    // The file input opens the picker itself; the area around it also accepts dropped files
    fileInput.addEventListener("change", () => takeFiles(fileInput.files));

    for (const name of ["dragenter", "dragover"]) {
        drop.addEventListener(name, (event) => {
            event.preventDefault();
            if (!busy) drop.classList.add("over");
        });
    }
    for (const name of ["dragleave", "drop"]) {
        drop.addEventListener(name, (event) => {
            event.preventDefault();
            drop.classList.remove("over");
        });
    }
    drop.addEventListener("drop", (event) => {
        if (!busy) takeFiles(event.dataTransfer.files);
    });

    /* FILE NAMES */

    const namer = (records) => {
        const pageOf = (record) => record.address - (record.address % 256);
        const versionsAt = new Map();

        for (const record of records) {
            if (!record.page) continue;
            const key = `${record.channel},${record.address}`;
            if (!versionsAt.has(key)) versionsAt.set(key, new Set());
            versionsAt.get(key).add(record.version);
        }

        const sets = new Map();
        const numberOf = new Map();

        for (const record of records) {
            if (!record.page || record.identity_lost) continue;
            const home = `${record.channel},${pageOf(record)}`;
            const homeVersions = versionsAt.get(home);
            if (!homeVersions || homeVersions.size !== 1) continue;
            if (!sets.has(home)) sets.set(home, []);
            sets.get(home).push(record);
        }

        for (const set of sets.values()) {
            const root = set.find((record) => record.address % 256 === 0);
            if (!root || !set.some((record) => record.address % 256 !== 0 && record.chain_pos > 0)) continue;

            const members = set.filter(
                (record) =>
                    record === root || (record.address % 256 !== 0 && record.chain_pos > 0) || record.address === root.address,
            );
            members.sort((a, b) => a.address - b.address || a.edition - b.edition || a.version - b.version);
            members.forEach((record, index) => numberOf.set(record, [root, index + 1]));
        }

        const used = new Set();

        return (record, extension) => {
            const channel = NABTS.recordName(record).split("-")[0];
            const edition = record.edition > 1 ? `e${record.edition}` : "";
            const plain = `Record-${channel}-${String(record.addr_text).toUpperCase()}-v${record.version}${edition}`;
            const numbered = numberOf.get(record);

            let name = numbered
                ? `Record-${channel}-${String(numbered[0].addr_text).toUpperCase()}-v${numbered[0].version}-${numbered[1]}`
                : plain;
            if (used.has(name)) name = plain;
            used.add(name);

            return `${name}.${extension}`;
        };
    };

    /* RENDERING */

    // Receiver grid → 1536 × 1152: whole pixels across, rows spread evenly down
    const scaleToPng = (rgba, gridWidth, gridHeight, out) => {
        const across = PNG_WIDTH / gridWidth;

        for (let y = 0; y < PNG_HEIGHT; y++) {
            const sourceRow = Math.min(gridHeight - 1, Math.floor((y * gridHeight) / PNG_HEIGHT));

            for (let x = 0; x < PNG_WIDTH; x++) {
                const source = (sourceRow * gridWidth + Math.floor(x / across)) * 4;
                const target = (y * PNG_WIDTH + x) * 4;
                out[target] = rgba[source];
                out[target + 1] = rgba[source + 1];
                out[target + 2] = rgba[source + 2];
                out[target + 3] = 255;
            }
        }
    };

    const canvas = document.createElement("canvas");
    canvas.width = PNG_WIDTH;
    canvas.height = PNG_HEIGHT;
    const context = canvas.getContext("2d");
    const image = context.createImageData(PNG_WIDTH, PNG_HEIGHT);
    const toPng = () => new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 0));

    /*
     * Decode one file and hand each page's image(s) to |save(name, blob, format)|.
     * |formats| lists the formats to save every page in (one for "Images only", PNG + still SVG for the upload ZIP) so the file is only decoded once
     */
    const exportFile = async (file, { grid, font, formats, pace }, save, onPage) => {
        const animated = formats.includes("svg");
        const { records } = NABTS.readT33(new Uint8Array(await file.arrayBuffer()));
        NABTS.interpret(records, grid, { font, pace: animated ? pace : "classic" });

        const pages = records.filter((record) => record.page);
        const imageName = namer(records);
        const rgba = new Uint8ClampedArray(grid[0] * grid[1] * 4);

        const render = async (page, title, format) => {
            if (format === "png") {
                const player = new NABTS.Player(page, grid, { font });
                player.advance(null);
                player.paintRGBA(rgba, null);
                scaleToPng(rgba, grid[0], grid[1], image.data);
                context.putImageData(image, 0, 0);
                return toPng();
            }
            const svg = NABTS.pageSVG(page, grid, { font, animated: format === "svg", title });
            return new Blob([svg], { type: "image/svg+xml" });
        };

        // Save one page in every format
        const saveAll = async (page, title, baseName) => {
            for (const format of formats) {
                const extension = format === "png" ? "png" : "svg";
                const name = `${baseName}.${extension}`;
                const blob = await render(page, title, format);
                await save(name, blob, format);
                saved++;
                lastSaved = { name, blob };
            }
        };

        let saved = 0;
        let lastSaved = null;

        for (const [index, record] of pages.entries()) {
            // Same base name for every format (the namer is only asked once per page)
            const baseName = imageName(record, "x").replace(/\.x$/, "");
            await saveAll(record.page, NABTS.recordLabel(record), baseName);
            onPage(index + 1, pages.length, lastSaved.name, lastSaved.blob);

            // A page that keeps something for the REVEAL key (the 1983 ExtraVision quizzes' answers) is saved again, revealed, under the same name with "-reveal" added
            const revealed =
                NABTS.hasReveal && NABTS.hasReveal(record)
                    ? NABTS.revealPage(record, grid, { font, pace: animated ? pace : "classic" })
                    : null;

            if (revealed) {
                await saveAll(revealed, `${NABTS.recordLabel(record)} (revealed)`, `${baseName}-reveal`);
                onPage(index + 1, pages.length, lastSaved.name, lastSaved.blob);
            }

            if (index % 4 === 3) await nextFrame();
        }

        return saved;
    };

    /* ZIP WRITER */

    // Minimal ZIP writer: PNGs are already compressed, so they are stored as they are.
    // SVGs and the T33 are deflated where the browser can (CompressionStream), as text shrinks to a tenth
    const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        return c >>> 0;
    });

    const crc32 = (bytes) => {
        let crc = 0xffffffff;
        for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
        return (crc ^ 0xffffffff) >>> 0;
    };

    const canDeflate = typeof CompressionStream === "function";
    const deflate = async (bytes) =>
        new Uint8Array(
            await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer(),
        );

    const makeZip = async (entries) => {
        const parts = [];
        const central = [];
        let offset = 0;
        const encoder = new TextEncoder();

        for (const { name, bytes } of entries) {
            const nameBytes = encoder.encode(name);
            const crc = crc32(bytes);
            const packed = canDeflate && /\.(svg|t33)$/i.test(name) ? await deflate(bytes) : null;
            const stored = packed || bytes;
            const method = packed ? 8 : 0;

            const local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);
            local.setUint16(6, 0x0800, true);
            local.setUint16(8, method, true);
            local.setUint32(14, crc, true);
            local.setUint32(18, stored.length, true);
            local.setUint32(22, bytes.length, true);
            local.setUint16(26, nameBytes.length, true);
            parts.push(local, nameBytes, stored);

            const entry = new DataView(new ArrayBuffer(46));
            entry.setUint32(0, 0x02014b50, true);
            entry.setUint16(4, 20, true);
            entry.setUint16(6, 20, true);
            entry.setUint16(8, 0x0800, true);
            entry.setUint16(10, method, true);
            entry.setUint32(16, crc, true);
            entry.setUint32(20, stored.length, true);
            entry.setUint32(24, bytes.length, true);
            entry.setUint16(28, nameBytes.length, true);
            entry.setUint32(42, offset, true);
            central.push(entry, nameBytes);

            offset += 30 + nameBytes.length + stored.length;
        }

        const centralSize = central.reduce((total, part) => total + part.byteLength, 0);
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, entries.length, true);
        end.setUint16(10, entries.length, true);
        end.setUint32(12, centralSize, true);
        end.setUint32(16, offset, true);

        return new Blob([...parts, ...central, end], { type: "application/zip" });
    };

    const download = (blob, name) => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    };

    /* EXPORTING */

    // Show the first few exported pages under the buttons
    const addPreview = (name, blob) => {
        const column = document.createElement("div");
        column.className = "col-6 col-sm-4 col-md-3";

        const figure = document.createElement("figure");
        figure.className = "mb-0";

        const img = document.createElement("img");
        img.className = "preview-image";
        img.src = URL.createObjectURL(blob);
        img.alt = name;

        const caption = document.createElement("figcaption");
        caption.className = "small text-body-secondary";
        caption.textContent = name;

        figure.append(img, caption);
        column.append(figure);
        preview.append(column);
    };

    /*
     * Run an export over every chosen file.
     * |formats|: the formats to save each page in.
     * |makeSaver(file)|: returns save(name, blob, format) for that file.
     * |finishFile(file)|: optional, runs after each file (e.g. download its ZIP).
     * |summary(total)|: the message shown when everything is done
     */
    const run = async ({ formats, makeSaver, finishFile, summary }) => {
        busy = true;
        refreshButtons();
        preview.replaceChildren();
        setProgress(0, 1);
        progress.hidden = false;

        const settings = {
            grid: gridSelect.value.split("x").map(Number),
            font: fontSelect.value || null,
            formats,
            pace: paceSelect.value,
        };
        let total = 0;
        let previews = 0;

        try {
            for (const [fileIndex, file] of files.entries()) {
                const label = files.length > 1 ? `${file.name} (${fileIndex + 1} of ${files.length})` : file.name;
                setStatus(`Decoding ${label}…`);
                await nextFrame();

                const save = await makeSaver(file);
                const count = await exportFile(file, settings, save, (done, of, name, blob) => {
                    setProgress(done, of);
                    setStatus(`${label}: page ${done} of ${of}`);

                    if (previews < PREVIEW_COUNT) {
                        previews++;
                        addPreview(name, blob);
                    }
                });

                total += count;
                if (finishFile) await finishFile(file);
            }

            setStatus(summary(total), "ok");
        } catch (error) {
            if (error?.name === "AbortError") setStatus("Cancelled.");
            else setStatus(`Export failed: ${error.message}`, "bad");
        } finally {
            busy = false;
            refreshButtons();
            progress.hidden = true;
        }
    };

    const folderName = (file) => file.name.replace(/\.t33$/i, "");
    const fileCount = () => `${files.length} file${files.length === 1 ? "" : "s"}`;

    // "Done" message for the Images only buttons
    const imagesSummary = (total) => {
        const kind = formatSelect.value === "png" ? "PNG" : "SVG";
        return `Done: ${total} ${kind}${total === 1 ? "" : "s"} from ${fileCount()}.`;
    };

    /*
     * Produced ZIP that will be used for submissions: one per T33, named after it ("<T33 name>.zip"), holding:
     *   <T33 name>.t33        the original file
     *   PNG/Record-....png    every page as a PNG (these become the sample's image gallery on the site)
     *   SVG/Record-....svg    every page as a still SVG
     */
    saveBundleButton.addEventListener("click", async () => {
        let entries = [];

        await run({
            formats: Object.keys(BUNDLE_FOLDERS),
            makeSaver: async (file) => {
                entries = [{ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }];
                return async (name, blob, format) =>
                    entries.push({ name: `${BUNDLE_FOLDERS[format]}/${name}`, bytes: new Uint8Array(await blob.arrayBuffer()) });
            },
            finishFile: async (file) => {
                download(await makeZip(entries), `${folderName(file)}.zip`);
                entries = [];
            },
            summary: (total) =>
                `Done: ${files.length === 1 ? "1 upload ZIP" : `${files.length} upload ZIPs`} with ${total} images (PNG and SVG).`,
        });
    });

    // Images only: save into a folder (Chrome, Edge), one subfolder per T33
    saveFolderButton.addEventListener("click", async () => {
        let root;
        try {
            root = await window.showDirectoryPicker({ mode: "readwrite" });
        } catch {
            return;
        }

        await run({
            formats: [formatSelect.value],
            makeSaver: async (file) => {
                const folder = await root.getDirectoryHandle(folderName(file), { create: true });
                return async (name, blob) => {
                    const handle = await folder.getFileHandle(name, { create: true });
                    const writable = await handle.createWritable();
                    await writable.write(blob);
                    await writable.close();
                };
            },
            summary: imagesSummary,
        });
    });

    // Images only: download as ZIP (every browser), one ZIP per T33
    saveZipButton.addEventListener("click", async () => {
        let entries = [];

        await run({
            formats: [formatSelect.value],
            makeSaver: async () => {
                entries = [];
                return async (name, blob) => entries.push({ name, bytes: new Uint8Array(await blob.arrayBuffer()) });
            },
            finishFile: async (file) => {
                download(await makeZip(entries), `${folderName(file)}-${formatSelect.value === "png" ? "PNGs" : "SVGs"}.zip`);
                entries = [];
            },
            summary: imagesSummary,
        });
    });
})();