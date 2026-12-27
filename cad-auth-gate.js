(function () {
    const LOGIN_URL = "/login.html";
    const nextPath = `${window.location.pathname || "/"}${window.location.search || ""}${window.location.hash || ""}`;
    const style = document.createElement("style");
    style.textContent = "html.cad-auth-pending body{visibility:hidden}";
    document.head.appendChild(style);
    document.documentElement.classList.add("cad-auth-pending");

    function loadScript(src, ready) {
        if (ready()) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Identity service timed out. Please retry.")), 15000);
            const complete = () => { clearTimeout(timer); ready() ? resolve() : reject(new Error("Identity service could not initialise.")); };
            const failed = () => { clearTimeout(timer); reject(new Error("Identity service could not load. Check your connection.")); };
            const existing = document.querySelector(`script[src="${src}"]`);
            if (existing) {
                existing.addEventListener("load", complete, { once: true });
                existing.addEventListener("error", failed, { once: true });
                return;
            }
            const script = document.createElement("script");
            script.src = src;
            script.async = false;
            script.onload = complete;
            script.onerror = failed;
            document.head.appendChild(script);
        });
    }

    function redirectToLogin() {
        window.location.replace(`${LOGIN_URL}?reauth=1&next=${encodeURIComponent(nextPath)}`);
    }

    async function verifySession() {
        try {
            if (!window._supabase) {
                await loadScript("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2", () => !!window.supabase?.createClient);
                await loadScript("/supabase-client.js", () => !!window._supabase);
            }
            const { data, error: sessionError } = await window._supabase.auth.getSession();
            if (sessionError) throw sessionError;
            if (!data?.session) {
                redirectToLogin();
                return;
            }
            const { data: verified, error: userError } = await window._supabase.auth.getUser();
            if (userError || !verified?.user) throw new Error("Your session could not be verified. Retry or sign in again.");
            const user = verified.user;
            const result = await window._supabase.from("profiles").select("*").eq("id", user.id).maybeSingle();
            if (result.error) throw new Error("Your account profile could not be loaded. Please retry.");
            const profile = result.data;
            if (!profile || !profile.role) throw new Error("Your account has no assigned profile or role. Contact the MetaCarbonics BD administrator.");
            if (profile.status && profile.status !== "active") throw new Error("Your account is not active. Contact the MetaCarbonics BD administrator.");
            const email = String(user.email || profile.email || "").toLowerCase();
            const isWarisAdmin = email === "hooda.waris0507@gmail.com" && profile.role === "admin";
            const allowedPreviews = new Set(["admin", "bd", "projectlead", "manager", "developer", "operations", "finance", "ceo", "farmer", "buyer", "investor"]);
            const requestedPreview = isWarisAdmin ? new URLSearchParams(window.location.search).get("preview") : null;
            const effectiveRole = requestedPreview && allowedPreviews.has(requestedPreview) ? requestedPreview : profile.role;
            const effectiveProfile = { ...profile, role: effectiveRole, actual_role: profile.role, is_role_preview: effectiveRole !== profile.role };
            window.MC_CURRENT_USER = { user, profile: effectiveProfile };
            document.documentElement.dataset.mcRole = effectiveRole || "user";
            window.dispatchEvent(new CustomEvent("mc-auth-ready", { detail: window.MC_CURRENT_USER }));
            document.documentElement.classList.remove("cad-auth-pending");
            return window.MC_CURRENT_USER;
        } catch (error) {
            window.MC_CURRENT_USER = null;
            // Keep protected content hidden while displaying a recoverable failure.
            const showError = () => {
                const panel = document.createElement("section");
                panel.style.cssText = "visibility:visible;position:fixed;inset:0;z-index:2147483647;background:#f6f8f6;color:#173c2b;padding:48px;font:18px/1.6 sans-serif;";
                panel.setAttribute("role", "alert");
                const heading = document.createElement("h1");
                heading.textContent = "Unable to open your workspace";
                const message = document.createElement("p");
                message.textContent = error.message || "Identity service unavailable. Please retry.";
                const retry = document.createElement("button");
                retry.textContent = "Retry";
                retry.onclick = () => window.location.reload();
                const login = document.createElement("a");
                login.href = `${LOGIN_URL}?reauth=1&next=${encodeURIComponent(nextPath)}`;
                login.textContent = " Sign in again";
                panel.append(heading, message, retry, login);
                document.body.appendChild(panel);
            };
            if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", showError, { once: true });
            else showError();
            return null;
        }
    }

    // The global account UI waits for this bootstrap instead of racing script loads.
    window.MC_CAD_AUTH_READY = verifySession();
})();
