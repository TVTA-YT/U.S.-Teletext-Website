(() => {
    "use strict";

    const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

    const getStoredTheme = () => localStorage.getItem("theme");
    const setStoredTheme = (theme) => localStorage.setItem("theme", theme);

    // Stored choice, or "auto" when nothing is stored
    const getPreferredTheme = () => getStoredTheme() || "auto";

    // "auto" becomes "light" or "dark" based on the OS setting
    const resolveTheme = (theme) =>
        theme === "auto" ? (darkQuery.matches ? "dark" : "light") : theme;

    const setTheme = (theme) => {
        document.documentElement.setAttribute("data-bs-theme", resolveTheme(theme));
    };

    // Apply right away (script is in <head>) to avoid a flash
    setTheme(getPreferredTheme());

    darkQuery.addEventListener("change", () => {
        if (getPreferredTheme() === "auto") setTheme("auto");
    });

    const ICONS = {
        light: "bi-brightness-high-fill",
        dark: "bi-moon-fill",
        auto: "bi-display-fill",
    };
    const LABELS = { light: "Light", dark: "Dark", auto: "Match system" };

    const showActiveTheme = (theme) => {
        const fab = document.getElementById("themeFab");
        const icon = fab?.querySelector(".theme-icon");
        if (icon) icon.innerHTML = `<i class="bi ${ICONS[theme]}" aria-hidden="true"></i>`;
        fab?.setAttribute("aria-label", `Theme (${LABELS[theme]})`);

        document.querySelectorAll(".theme-choice").forEach((btn) => {
            const isActive = btn.dataset.theme === theme;
            btn.classList.toggle("active", isActive);
            btn.setAttribute("aria-pressed", String(isActive));
        });
    };

    window.addEventListener("DOMContentLoaded", () => {
        showActiveTheme(getPreferredTheme());

        document.querySelectorAll(".theme-choice").forEach((btn) => {
            btn.addEventListener("click", () => {
                const theme = btn.dataset.theme;
                setStoredTheme(theme);
                setTheme(theme);
                showActiveTheme(theme);

                // Close the drawer through Bootstrap's own close button,
                // so no Bootstrap import is needed here
                document.querySelector('#themeDrawer [data-bs-dismiss="drawer"]')?.click();
            });
        });
    });
})();