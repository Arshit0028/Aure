/* Set the theme before first paint so dark-mode users don't get a white
         flash while React boots. */
      (function () {
        try {
          var saved = localStorage.getItem("erp-theme");
          var dark = saved
            ? saved === "dark"
            : window.matchMedia("(prefers-color-scheme: dark)").matches;
          document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
        } catch (e) {
          document.documentElement.setAttribute("data-theme", "light");
        }
      })();
