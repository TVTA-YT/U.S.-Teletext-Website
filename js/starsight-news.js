// StarSight tabs: shows a "News" tab next to the guide when the JSON has news pages.
// Called from starsight.js after the data loads: setupStarSightTabs(data)

(function () {
    const esc = (s) =>
        String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

    const byId = (id) => document.getElementById(id);

    // Page text control codes: `d ... `e = highlighted text, `i = status column (score/time).
    // `a and any other `x codes are dropped.
    function formatNewsText(text) {
        let out = "";
        let open = false;
        for (let i = 0; i < text.length; i++) {
            if (text[i] !== "`") {
                out += esc(text[i]);
                continue;
            }
            const code = text[++i];
            if (code === "d" && !open) {
                out += '<strong class="news-highlight">';
                open = true;
            } else if (code === "e" && open) {
                out += "</strong>";
                open = false;
            } else if (code === "i") {
                out += "\u0001";
            }
        }
        if (open) out += "</strong>";
        return out.replace(/\u0001([^\n]*)/g, '<span class="news-status"> $1</span>');
    }

    function renderScoreboard(page) {
        const rows = page.text
            .split("\n")
            .filter((l) => l.trim())
            .map((line) => {
                const [left, right] = line.split("`i");
                return `<li class="d-flex justify-content-between border-bottom"><span>${esc(left.trim())}</span><span class="news-status">${esc((right || "").trim())}</span></li>`;
            });
        return `<ul class="list-unstyled news-scoreboard mb-0">${rows.join("")}</ul>`;
    }

    // News tab

    function buildNewsTab(news) {
        const pane = byId("newsPane");
        const pages = news.pages || [];
        const sections = (news.sections || []).filter((s) => pages.some((p) => p.section === s.id));
        if (!sections.length) return false;

        pane.innerHTML = `
            <div class="row g-3 pb-3">
                <div class="col-12 md:col-4 lg:col-3">
                    <label for="newsSectionSelect" class="form-label fw-bold">Section</label>
                    <select class="form-select mb-3" id="newsSectionSelect"></select>
                    <div class="list-group news-page-list" id="newsPageList" role="listbox" aria-label="News pages"></div>
                </div>
                <div class="col-12 md:col-8 lg:col-9">
                    <div class="d-flex justify-content-between align-items-baseline mb-2" id="newsViewerHeader">
                        <h2 class="h3 mb-0" id="newsSectionTitle"></h2>
                        <span class="fw-bold" id="newsPageNumber"></span>
                    </div>
                    <article class="card news-card" id="newsPageCard"><div class="card-body" id="newsPageView" aria-live="polite"></div></article>
                </div>
            </div>`;

        const select = byId("newsSectionSelect");
        select.innerHTML = sections
            .map((s) => `<option value="${s.id}">${esc(s.name)} (${pages.filter((p) => p.section === s.id).length})</option>`)
            .join("");

        function showPage(page, section) {
            const sectionName = section.name;
            const when = new Date(page.written).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
            const body = /Scoreboard/i.test(page.title || "")
                ? renderScoreboard(page)
                : `<div class="news-text">${formatNewsText(page.text)}</div>`;
            byId("newsPageCard").dataset.section = section.id;
            byId("newsSectionTitle").textContent = sectionName;
            byId("newsPageNumber").textContent = "Page " + page.page;
            byId("newsPageView").innerHTML = `
                <h2 class="h4">${esc(page.title || "Page " + page.page)}</h2>
                <p class="small news-meta">Written ${esc(when)}${page.area ? " &middot; area " + page.area : ""}</p>
                ${body}`;
            byId("newsPageList")
                .querySelectorAll("button")
                .forEach((b) => {
                    const active = Number(b.dataset.page) === page.page;
                    b.classList.toggle("active", active);
                    b.setAttribute("aria-selected", String(active));
                });
        }

        function showSection(id) {
            const section = sections.find((s) => s.id === id);
            const list = byId("newsPageList");
            list.innerHTML = "";
            const sectionPages = pages
                .filter((p) => p.section === id)
                .sort((a, b) => a.area - b.area || a.page - b.page);
            const weather = section.name === "Weather";
            let lastArea = null;
            for (const p of sectionPages) {
                if (weather && p.area !== lastArea) {
                    lastArea = p.area;
                    const heading = document.createElement("div");
                    heading.className = "list-group-item bg-body-secondary small text-uppercase fw-bold";
                    heading.textContent = "Area " + p.area;
                    list.appendChild(heading);
                }
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "list-group-item list-group-item-action d-flex justify-content-between";
                btn.dataset.page = p.page;
                btn.setAttribute("role", "option");
                btn.innerHTML = `<span>${esc(p.title || "Page " + p.page)}</span><span class="text-muted small">${p.page}</span>`;
                btn.addEventListener("click", () => showPage(p, section));
                list.appendChild(btn);
            }
            showPage(sectionPages[0], section);
        }

        select.addEventListener("change", () => showSection(Number(select.value)));
        showSection(sections[0].id);
        return true;
    }

    // Entry point

    window.setupStarSightTabs = function (data) {
        const tabBar = byId("starsightTabs");
        if (!tabBar) return;

        const hasNews = !!(data.news && Array.isArray(data.news.pages) && data.news.pages.length) && buildNewsTab(data.news);

        byId("newsTabItem").classList.toggle("d-none", !hasNews);

        // Keep the page unchanged for files with no news
        tabBar.classList.toggle("d-none", !hasNews);
    };
})();