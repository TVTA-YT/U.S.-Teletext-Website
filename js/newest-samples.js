(() => {
    // ^ Spell out the complete service name for these services
    const SERVICE_LABELS = {
        "ABC-PLUS": "ABC PLUS",
        "AGTEXT": "KET AGTEXT",
        "IPTV-AGIDS": "IPTV AGIDS",
        "KCET-TEXT": "KCET Newsline",
        "WISINFOTEXT": "Wisconsin Infotext"
    };

    // ^ Logo file names for the card header
    const SERVICE_LOGOS = {
        "Acquire": "Acquire",
        "DaTaVizion": "DaTaVizion",
        "Edutel": "TVO",
        "Electra": "Electra",
        "ExtraVision": "ExtraVision",
        "Keyfax": "Keyfax",
        "NBC Teletext": "NBC-Teletext",
        "SSS Cabletext": "SSS-1981",
        "SSS Teletext": "SSS",
        "Virtext": "WGN9",
        "WISINFOTEXT": "WHA"
    };

    // ^ TV image for each text and EPG service
    const TEXT_SERVICE_IMAGES = {
        "ABC-PLUS": "ABC-PLUS-TV",
        "AGTEXT": "KET-AGTEXT-TV",
        "Gemstar": "Gemstar-TV",
        "IPTV-AGIDS": "IPTV-AGIDS-TV",
        "KCET-TEXT": "KCET-TV",
        "PENNTEXT": "PENNTEXT-TV",
        "StarSight": "StarSight-TV",
        "WISINFOTEXT": "Wisconsin-Infotext-Text-TV"
    };

    // ^ EPG guide pages and their R2 folders
    const EPG_GUIDES = {
        starsight: { page: "html/starsight-data.html", folder: "starsight" },
        gemstar: { page: "html/gemstar-data.html", folder: "gemstar" }
    };

    const MONTHS = [
        "Jan.", "Feb.", "Mar.", "Apr.", "May", "Jun.",
        "Jul.", "Aug.", "Sep.", "Oct.", "Nov.", "Dec."
    ];

    // & Convert numeric date (1985-01-01) to short date (Jan. 1, 1985)
    function formatDate(value) {
        const text = String(value ?? "").trim();
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
        const month = match && MONTHS[Number(match[2]) - 1];
        if (!month) return text || "Date unknown";

        // The day is unknown (1992-11-00), so only show the month and year
        if (Number(match[3]) === 0) return `${month} ${match[1]}`;
        return `${month} ${Number(match[3])}, ${match[1]}`;
    }

    function hasRealValue(value) {
        const text = String(value ?? "").trim().toLowerCase();
        return text !== "" && text !== "null" && text !== "n/a";
    }

    // & Viewer links
    function getViewerURL(row, sampleID) {
        const isNabts = row.NABTS_Stream !== undefined;
        if (!hasRealValue(isNabts ? row.NABTS_Stream : row.Teletext_Sample)) return "";

        const page = isNabts ? "html/nabts-viewer.html" : "html/wst-viewer.html";
        return `${page}?service=${encodeURIComponent(row.Dataset)}&sample=${sampleID}`;
    }

    // & Links for a text or EPG sample, based on which columns the service uses (same rules as render-results.js)
    function getTextLinks(row) {

        // For StarSight and Gemstar, open the JSON file in the "Data" column on that service's guide page
        const guide = EPG_GUIDES[row.Dataset];
        if (guide) {
            if (!hasRealValue(row.Data)) return [];

            // Account for whether ".json" is included in the filename in the "Data" column
            const jsonName = String(row.Data).trim();
            const jsonURL = `/files/${guide.folder}/${/\.json$/i.test(jsonName) ? jsonName : `${jsonName}.json`}`;
            return [{ label: "Program Guide", href: `${guide.page}?json=${encodeURIComponent(jsonURL)}` }];
        }

        // ABC PLUS, IPTV AGIDS, PENNTEXT, and Wisconsin Infotext use TEXT1 and TEXT2; KCET Newsline and AGTEXT use HTML_Link
        const directory = `/files/${encodeURIComponent(row.Service_Name)}/${encodeURIComponent(row.Year)}/`;
        return [["TEXT1", "TEXT1"], ["TEXT2", "TEXT2"], ["HTML_Link", "HTML"]]
            .filter(([column]) => hasRealValue(row[column]))
            .map(([column, label]) => ({ label, href: directory + encodeURIComponent(String(row[column]).trim()) }));
    }

    // & Create the element
    function createElement(tag, className, text) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text) element.textContent = text;
        return element;
    }

    // & A text link with extra words used for screen readers
    function createLink(href, label, context) {
        const link = createElement("a", "", label);
        link.href = href;
        link.append(createElement("span", "visually-hidden", ` for ${context}`));
        return link;
    }

    // & Create card header: the service's logo (when there is one) above its name
    function createHeader(row, service) {
        const header = createElement("div", "newest-sample-header");
        const logoName = SERVICE_LOGOS[row.Service_Name];

        if (logoName) {
            for (const [color, themeClass] of [["yellow", "dark-mode-image"], ["black", "light-mode-image"]]) {
                const logo = createElement("img", `newest-sample-logo ${themeClass}`);

                // For screen readers, do not read the logo
                logo.alt = "";
                logo.loading = "lazy";
                logo.decoding = "async";
                logo.src = `images/${logoName}_${color}.png`;
                header.append(logo);
            }
        }

        header.append(createElement("h4", "", service));
        return header;
    }

    // & Date added and contributor lines, shared by both kinds of cards
    function createDetails(row) {

        // "Date_Added" may include a time; only use the date part
        const dateAdded = formatDate(String(row.Date_Added ?? "").slice(0, 10));
        const details = [createElement("p", "newest-sample-detail", `Added: ${dateAdded}`)];

        if (hasRealValue(row.Recovered_By)) {
            details.push(createElement("p", "newest-sample-detail", `Contributor: ${row.Recovered_By}`));
        }

        return details;
    }

    // & Create the card for each text or EPG sample
    function createTextCard(row) {
        const service = SERVICE_LABELS[row.Service_Name] ?? row.Service_Name ?? "Text service";
        const date = formatDate(row.Date);
        const sampleLinks = getTextLinks(row);

        const card = createElement("li", "newest-sample newest-text-sample");

        // Style the services with CSS. This is mainly here because Gemstar and StarSight use magenta instead of green, which is used for text services
        card.dataset.service = row.Dataset;

        const header = createElement("div", "newest-sample-header");
        header.append(createElement("h4", "", service));

        // Skip the image when using keyboard or screen readers
        const imageLink = createElement(sampleLinks.length ? "a" : "div", "newest-sample-image");
        if (sampleLinks.length) {
            imageLink.href = sampleLinks[0].href;
            imageLink.tabIndex = -1;
        }
        imageLink.setAttribute("aria-hidden", "true");

        const imageName = TEXT_SERVICE_IMAGES[row.Service_Name];
        if (imageName) {
            for (const [suffix, themeClass] of [["", "dark-mode-image"], ["_light", "light-mode-image"]]) {
                const image = createElement("img", themeClass);
                image.alt = "";
                image.loading = "lazy";
                image.decoding = "async";
                image.src = `images/${imageName}${suffix}.png`;
                imageLink.append(image);
            }
        } else {
            imageLink.append(createElement("div", "newest-sample-title", service));
        }

        const links = createElement("div", "newest-sample-links");
        sampleLinks.forEach(({ label, href }) => links.append(createLink(href, label, `${service}, ${date}`)));

        card.append(header, imageLink, createElement("p", "newest-sample-date", date), ...createDetails(row), links);
        return card;
    }

    // & Create the card for each teletext sample
    function createCard(row) {
        const service = SERVICE_LABELS[row.Service_Name] ?? row.Service_Name ?? "Teletext";
        const date = formatDate(row.Date);
        const sampleID = encodeURIComponent(row.NAT_ID || row.IA_ID);
        const galleryURL = `html/teletext-sample-image-gallery.html?stream=${sampleID}`;

        const card = createElement("li", "newest-sample");
        card.append(createHeader(row, service));

        // For keyboards and screen readers, skip the "Images" link in the thumbnail
        const imageLink = createElement("a", "newest-sample-image");
        imageLink.href = galleryURL;
        imageLink.tabIndex = -1;
        imageLink.setAttribute("aria-hidden", "true");

        // Display the thumbnail if available
        if (row.Thumbnail) {
            const image = createElement("img");
            image.alt = "";
            image.loading = "lazy";
            image.decoding = "async";
            image.addEventListener("error", () => imageLink.replaceChildren("No preview available"), { once: true });
            image.src = row.Thumbnail;
            imageLink.append(image);
        } else {
            imageLink.append("No preview available")
        }

        card.append(imageLink, createElement("p", "newest-sample-date", date), ...createDetails(row));

        const links = createElement("div", "newest-sample-links");
        const context = `${service}, ${date}`;
        links.append(createLink(galleryURL, "Images", context));

        // Only samples with an available teletext stream can be opened in their respective viewers
        const viewerURL = getViewerURL(row, sampleID);
        if (viewerURL) links.append(createLink(viewerURL, "Viewer", context));

        card.append(links);
        return card;
    }

    function createScrollButton(icon, label) {
        const button = createElement("button");
        button.type = "button";
        button.setAttribute("aria-label", label);
        const iconElement = createElement("i", `bi ${icon}`);
        iconElement.setAttribute("aria-hidden", "true");
        button.append(iconElement);
        return button;
    }

    function renderScroller(container, rows, { headingId, buildCard }) {
        const scroller = createElement("div", "newest-samples-scroll");
        scroller.tabIndex = 0;
        scroller.setAttribute("role", "region");
        scroller.setAttribute("aria-labelledby", headingId);

        const list = createElement("ul", "newest-samples-list");
        list.setAttribute("role", "list");
        list.append(...rows.map(buildCard));
        scroller.append(list);

        const previous = createScrollButton("bi-chevron-left", "Scroll to newer samples");
        const next = createScrollButton("bi-chevron-right", "Scroll to older samples");
        const controls = createElement("div", "newest-samples-controls");
        controls.append(previous, next);

        function scrollByPage(direction) {
            const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            scroller.scrollBy({
                left: direction * scroller.clientWidth * 0.9,
                behavior: reduceMotion ? "auto" : "smooth"
            });
        }

        // Disable buttons when the left or right edge is reached
        function updateButtons() {
            previous.disabled = scroller.scrollLeft <= 1;
            next.disabled = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 1;
        }

        previous.addEventListener("click", () => scrollByPage(-1));
        next.addEventListener("click", () => scrollByPage(1));
        scroller.addEventListener("scroll", updateButtons, { passive: true });
        window.addEventListener("resize", updateButtons);

        container.replaceChildren(controls, scroller);
        updateButtons();
    }

    // & Fetch the samples for one scroller and render it
    async function loadScroller({ containerId, apiURL, name, ...options }) {
        const container = document.getElementById(containerId);
        if (!container) return;

        try {
            const response = await fetch(apiURL);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const rows = await response.json();
            if (!Array.isArray(rows)) throw new Error("API response was not an array");

            if (rows.length === 0) {
                container.replaceChildren(createElement("p", "text-center", `No ${name} found.`));
                return;
            }

            renderScroller(container, rows, options);
        } catch (error) {
            container.replaceChildren(createElement("p", "text-center", `Could not load the newest ${name}.`));
            console.error(`Could not load the newest ${name}:`, error);
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        loadScroller({
            containerId: "newest-samples",
            headingId: "newest-samples-heading",
            apiURL: "/api/newest-teletext-samples",
            name: "teletext samples",
            buildCard: createCard
        });

        loadScroller({
            containerId: "newest-text-samples",
            headingId: "newest-text-samples-heading",
            apiURL: "/api/recent-additions",
            name: "text and EPG samples",
            buildCard: createTextCard
        });
    });
})();