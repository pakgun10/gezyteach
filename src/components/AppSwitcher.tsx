import type { FC } from "hono/jsx";
import { portalUrl } from "../services/app-switcher.service";
import { Icon } from "./Brand";

/**
 * Pengalih aplikasi Gezy di header: tombol ikon grid "Aplikasi"
 * (target sentuh 44×44px) membuka panel dropdown berisi aplikasi Gezy
 * yang boleh dipakai pengguna ini.
 *
 * Daftar diambil malas (lazy) saat panel pertama kali dibuka, dari
 * /api/app-switcher — server yang menghubungi GezyLogin dengan token
 * client_credentials; secret/token tidak pernah sampai ke browser.
 * Aplikasi yang sedang dibuka (GezyTeach) ditandai "Di sini" dan tidak
 * bisa diklik; aplikasi lain menaut ke href dari pusat. Bila daftar
 * gagal diambil (pengguna lokal tanpa sub / pusat tidak menjawab),
 * panel hanya menampilkan tautan Portal.
 *
 * Komponen ini muncul di topbar HP, sidebar desktop, dan header
 * portal siswa — script-nya terikat ke wrapper-nya sendiri (pola
 * ThemeToggle), jadi beberapa instance dalam satu halaman aman.
 * `align="left"` untuk sidebar desktop: panel 18rem rata-kanan di
 * sidebar 16rem akan keluar layar kiri, jadi panel dibuka ke kanan
 * menimpa konten.
 */
export const AppSwitcher: FC<{ align?: "left" | "right" }> = ({
  align = "right",
}) => {
  const script = `
    (function (wrap) {
      if (!wrap) return;
      var btn = wrap.querySelector("[data-app-switcher-btn]");
      var panel = wrap.querySelector("[data-app-switcher-panel]");
      var list = wrap.querySelector("[data-app-switcher-list]");
      var status = wrap.querySelector("[data-app-switcher-status]");
      var loaded = false;
      var loading = false;

      function closePanel() {
        panel.hidden = true;
        btn.setAttribute("aria-expanded", "false");
      }
      function openPanel() {
        document.querySelectorAll("[data-app-switcher-panel]").forEach(function (p) {
          if (p !== panel) p.hidden = true;
        });
        document.querySelectorAll("[data-app-switcher-btn]").forEach(function (b) {
          if (b !== btn) b.setAttribute("aria-expanded", "false");
        });
        panel.hidden = false;
        btn.setAttribute("aria-expanded", "true");
        loadApps();
      }

      function iconEl(app) {
        var span = document.createElement("span");
        span.className = "gt-app-switcher-icon";
        span.setAttribute("aria-hidden", "true");
        if (app.icon && /^https?:\\/\\//.test(app.icon)) {
          var img = document.createElement("img");
          img.src = app.icon;
          img.alt = "";
          img.loading = "lazy";
          span.appendChild(img);
        } else {
          span.textContent = app.icon || (app.name || "?").trim().charAt(0).toUpperCase();
        }
        return span;
      }

      function renderApps(apps) {
        list.textContent = "";
        apps.forEach(function (app) {
          var name = document.createElement("span");
          name.className = "gt-app-switcher-name";
          name.textContent = app.name;
          if (app.current) {
            var div = document.createElement("div");
            div.className = "gt-app-switcher-item is-current";
            div.setAttribute("aria-current", "page");
            var badge = document.createElement("span");
            badge.className = "gt-app-switcher-badge";
            badge.textContent = "Di sini";
            div.appendChild(iconEl(app));
            div.appendChild(name);
            div.appendChild(badge);
            list.appendChild(div);
          } else {
            var a = document.createElement("a");
            a.className = "gt-app-switcher-item";
            a.href = app.href;
            a.appendChild(iconEl(app));
            a.appendChild(name);
            list.appendChild(a);
          }
        });
      }

      function loadApps() {
        if (loaded || loading) return;
        loading = true;
        status.hidden = false;
        fetch("/api/app-switcher", {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        })
          .then(function (res) {
            if (!res.ok) throw new Error("gagal");
            return res.json();
          })
          .then(function (data) {
            loaded = true;
            status.hidden = true;
            if (data && Array.isArray(data.apps) && data.apps.length) {
              renderApps(data.apps);
            }
            // apps kosong = fallback: panel hanya tautan Portal.
          })
          .catch(function () {
            // Gagal: biarkan panel hanya berisi tautan Portal, dan
            // izinkan coba lagi pada pembukaan berikutnya.
            status.hidden = true;
          })
          .finally(function () {
            loading = false;
          });
      }

      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (panel.hidden) openPanel();
        else closePanel();
      });
      panel.addEventListener("click", function (e) {
        e.stopPropagation();
      });
      document.addEventListener("click", function () {
        if (!panel.hidden) closePanel();
      });
      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape" && !panel.hidden) {
          closePanel();
          btn.focus();
        }
      });
    })(document.currentScript.previousElementSibling);
  `;
  return (
    <>
      <div class="gt-app-switcher" data-app-switcher>
        <button
          type="button"
          class="gt-app-switcher-btn"
          aria-label="Aplikasi"
          aria-haspopup="true"
          aria-expanded="false"
          data-app-switcher-btn
        >
          <Icon name="grid" class="h-6 w-6" />
        </button>
        <div
          class={`gt-app-switcher-panel ${align === "left" ? "gt-app-switcher-panel-left" : ""}`}
          role="menu"
          aria-label="Aplikasi Gezy"
          hidden
          data-app-switcher-panel
        >
          <p class="gt-app-switcher-title">Aplikasi Gezy</p>
          <p class="gt-app-switcher-status" hidden data-app-switcher-status>
            Memuat aplikasi…
          </p>
          <div data-app-switcher-list />
          <a class="gt-app-switcher-portal" href={portalUrl()}>
            <span class="gt-app-switcher-icon" aria-hidden="true">
              <Icon name="home" class="h-5 w-5" />
            </span>
            <span class="gt-app-switcher-name">Portal GezyLogin</span>
          </a>
        </div>
      </div>
      <script dangerouslySetInnerHTML={{ __html: script }} />
    </>
  );
};
