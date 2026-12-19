// Fetch total and available-sample counts from the API
// and display them in their respective elements.
async function renderTotalRecordCount() {
    const teletextCountEl = document.getElementById("total-record-count");
    const nonTeletextCountEl = document.getElementById("total-record-count-non-teletext");
    const teletextSampleCountEl = document.getElementById("available-sample-count");
    const nonTeletextSampleCountEl = document.getElementById("available-sample-count-non-teletext");

    const acquireCountEl = document.getElementById("acquire-count");
    const datavizionCountEl = document.getElementById("datavizion-count");
    const edutelCountEl = document.getElementById("edutel-count");
    const electraCountEl = document.getElementById("electra-count");
    const extravisionCountEl = document.getElementById("extravision-count");
    const keyfaxCountEl = document.getElementById("keyfax-count");
    const nbcTeletextCountEl = document.getElementById("nbc-teletext-count");
    const sssCabletextCountEl = document.getElementById("sss-cabletext-count");
    const sssTeletextCountEl = document.getElementById("sss-teletext-count");
    const virtextCountEl = document.getElementById("virtext-count");
    const wisconsinInfotextTeletextServiceCountEl = document.getElementById("wisconsin-infotext-teletext-count");

    const abcPlusCountEl = document.getElementById("abc-plus-count");
    const kcetCountEl = document.getElementById("kcet-count");
    const ketAgtextCountEl = document.getElementById("ket-agtext-count");
    const wisconsinInfotextTextServiceCountEl = document.getElementById("wisconsin-infotext-text-count");
    const iptvAgidsCountEl = document.getElementById("iptv-agids-count");
    const penntextCountEl = document.getElementById("penntext-count");

    // Don't make an API request if none of the count elements exist.
    const countElements = [
        teletextCountEl,
        nonTeletextCountEl,
        teletextSampleCountEl,
        nonTeletextSampleCountEl,
        acquireCountEl,
        datavizionCountEl,
        edutelCountEl,
        electraCountEl,
        extravisionCountEl,
        keyfaxCountEl,
        nbcTeletextCountEl,
        sssCabletextCountEl,
        sssTeletextCountEl,
        virtextCountEl,
        abcPlusCountEl,
        kcetCountEl,
        ketAgtextCountEl,
        wisconsinInfotextTeletextServiceCountEl,
        wisconsinInfotextTextServiceCountEl,
        iptvAgidsCountEl,
        penntextCountEl
    ];

    if (!countElements.some(Boolean)) return;

    const API_URL = "/api/counts";

    try {
        const response = await fetch(API_URL);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const counts = await response.json();

        /*
         * Overall Teletext counts
         *
         * Expected API structure:
         *
         * counts.teletext.total
         * counts.teletext.availableSamples
         */
        const teletextTotal = Number(
            counts.teletext?.total ?? 0
        );

        const teletextAvailableSamples = Number(
            counts.teletext?.availableSamples ?? 0
        );

        /*
         * Overall non-Teletext counts
         */
        const nonTeletextTotal = Number(
            counts.nonTeletext?.total ?? 0
        );

        const nonTeletextAvailableSamples = Number(
            counts.nonTeletext?.availableSamples ?? 0
        );

        /*
         * Individual dataset counts
         *
         * Expected API structure:
         *
         * counts.datasets.datavizion.total
         * counts.datasets.datavizion.availableSamples
         */
        const datasetCounts = counts.datasets ?? {};

        const acquireSamples = Number(
            datasetCounts.acquire?.availableSamples ?? 0
        );

        const datavizionSamples = Number(
            datasetCounts.datavizion?.availableSamples ?? 0
        );

        const edutelSamples = Number(
            datasetCounts.edutel?.availableSamples ?? 0
        );

        const electraSamples = Number(
            datasetCounts.electra?.availableSamples ?? 0
        );

        const extravisionSamples = Number(
            datasetCounts.extravision?.availableSamples ?? 0
        );

        const keyfaxSamples = Number(
            datasetCounts.keyfax?.availableSamples ?? 0
        );

        const nbcTeletextSamples = Number(
            datasetCounts.nbcTeletext?.availableSamples ?? 0
        );

        const sssTeletextSamples = Number(
            datasetCounts.sssTeletext?.availableSamples ?? 0
        );

        const sssCabletextSamples = Number(
            datasetCounts.sssCabletext?.availableSamples ?? 0
        );

        const virtextSamples = Number(
            datasetCounts.virtext?.availableSamples ?? 0
        );

        const abcPlusSamples = Number(
            datasetCounts.abcPlus?.availableSamples ?? 0
        );

        const kcetSamples = Number(
            datasetCounts.kcet?.availableSamples ?? 0
        );

        const ketAgtextSamples = Number(
            datasetCounts.ketAgtext?.availableSamples ?? 0
        );

        const wisconsinInfotextTextSamples = Number(
            datasetCounts.wisconsinInfotextText?.availableSamples ?? 0
        );

        const wisconsinInfotextTeletextSamples = Number(
            datasetCounts.wisconsinInfotextTeletext?.availableSamples ?? 0
        );

        const iptvAgidsSamples = Number(
            datasetCounts.iptvAgids?.availableSamples ?? 0
        );

        const penntextSamples = Number(
            datasetCounts.penntext?.availableSamples ?? 0
        );

        // Teletext sample counts
        if (teletextCountEl) {
            teletextCountEl.textContent = teletextTotal.toLocaleString();
        }

        if (teletextSampleCountEl) {
            teletextSampleCountEl.textContent = teletextAvailableSamples.toLocaleString();
        }

        // Non-teletext sample counts
        if (nonTeletextCountEl) {
            nonTeletextCountEl.textContent = nonTeletextTotal.toLocaleString();
        }

        if (nonTeletextSampleCountEl) {
            nonTeletextSampleCountEl.textContent = nonTeletextAvailableSamples.toLocaleString();
        }

        // Individual sample counts
        if (acquireCountEl) {
            acquireCountEl.textContent = acquireSamples.toLocaleString();
        }

        if (datavizionCountEl) {
            datavizionCountEl.textContent = datavizionSamples.toLocaleString();
        }

        if (edutelCountEl) {
            edutelCountEl.textContent = edutelSamples.toLocaleString();
        }

        if (electraCountEl) {
            electraCountEl.textContent = electraSamples.toLocaleString();
        }

        if (extravisionCountEl) {
            extravisionCountEl.textContent = extravisionSamples.toLocaleString();
        }

        if (keyfaxCountEl) {
            keyfaxCountEl.textContent = keyfaxSamples.toLocaleString();
        }

        if (nbcTeletextCountEl) {
            nbcTeletextCountEl.textContent = nbcTeletextSamples.toLocaleString();
        }

        if (sssCabletextCountEl) {
            sssCabletextCountEl.textContent = sssCabletextSamples.toLocaleString();
        }

        if (sssTeletextCountEl) {
            sssTeletextCountEl.textContent = sssTeletextSamples.toLocaleString();
        }

        if (virtextCountEl) {
            virtextCountEl.textContent = virtextSamples.toLocaleString();
        }

        if (abcPlusCountEl) {
            abcPlusCountEl.textContent = abcPlusSamples.toLocaleString();
        }

        if (kcetCountEl) {
            kcetCountEl.textContent = kcetSamples.toLocaleString();
        }

        if (ketAgtextCountEl) {
            ketAgtextCountEl.textContent = ketAgtextSamples.toLocaleString();
        }

        if (wisconsinInfotextTextServiceCountEl) {
            wisconsinInfotextTextServiceCountEl.textContent = wisconsinInfotextTextSamples.toLocaleString();
        }

        if (wisconsinInfotextTeletextServiceCountEl) {
            wisconsinInfotextTeletextServiceCountEl.textContent = wisconsinInfotextTeletextSamples.toLocaleString();
        }

        if (iptvAgidsCountEl) {
            iptvAgidsCountEl.textContent = iptvAgidsSamples.toLocaleString();
        }

        if (penntextCountEl) {
            penntextCountEl.textContent = penntextSamples.toLocaleString();
        }

    } catch (error) {
        // Display "-" if the API cannot be reached.
        countElements.forEach((element) => {
            if (element) {
                element.textContent = "-";
            }
        });

        console.error("Could not load total record/sample count:", error);
    }
}

document.addEventListener("DOMContentLoaded", renderTotalRecordCount);
