if (!window._supabase) {
    throw new Error("Supabase client is not initialized. Load supabase-client.js before auth.js");
}
const _supabase = window._supabase;
const INACTIVITY_LIMIT_MS = 10 * 60 * 1000;
const ACTIVITY_KEY = "mc:last-activity-ts";
const FORCE_LOGOUT_KEY = "mc:force-logout";
const TAB_ID = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

let sessionGuardStarted = false;
let logoutInProgress = false;
let inactivityInterval = null;
let lastActivityWrite = 0;

async function ensureProfileForCurrentUser() {
    const {
        data: { user },
        error: userError
    } = await _supabase.auth.getUser();

    if (userError || !user) throw new Error("Your session could not be verified. Please sign in again.");
    // Profiles and access roles are provisioned by administrators, never by login.
    const { data: profile, error } = await _supabase.from("profiles").select("*").eq("id", user.id).maybeSingle();
    if (error) throw new Error("Your account profile could not be loaded. Please retry.");
    if (!profile || !profile.role) throw new Error("Your account has no assigned profile or role. Contact the MetaCarbonics BD administrator.");
    if (profile.status && profile.status !== "active") throw new Error("Your account is not active. Contact the MetaCarbonics BD administrator.");
    return profile;
}

// Keep connection failures distinct from credential and account errors.
function getAuthErrorMessage(error) {
    const message = String(error?.message || "");
    if (error?.name === "AuthRetryableFetchError" || /failed to fetch|fetch failed|networkerror|network request failed|load failed/i.test(message)) {
        return "Cannot connect to the sign-in service. Check your connection; if this continues, the MetaCarbonics administrator must check the Supabase project and configured Project URL. Your email and password have not been verified.";
    }
    return message || "Sign-in could not be completed. Please try again.";
}

function getLoginDestination(next, role) {
    const roleHome = ["buyer", "investor", "bd", "projectlead", "finance", "ceo", "admin"].includes(role)
        ? "/metacarbonics-arr/climalink.html"
        : "/metacarbonics-arr/index.html#projects";
    if (!next || next === "index.html" || next === "/index.html") return roleHome;
    try {
        const url = new URL(next, window.location.origin + "/");
        // Only same-origin content pages; never loop through authentication pages.
        if (url.origin !== window.location.origin || /\/(login|signup|reset-password)\.html$/i.test(url.pathname)) return roleHome;
        if (!url.pathname.endsWith(".html") && !url.pathname.endsWith("/")) return roleHome;
        return url.pathname + url.search + url.hash;
    } catch (_) {
        return roleHome;
    }
}

// LOGIN
async function login(email, password, redirectTo) {
    const { error } = await _supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    // Keep only the most recent login session active across devices/browsers.
    await _supabase.auth.signOut({ scope: "others" });
    await ensureProfileForCurrentUser();
    startSessionGuards();
    const current = await getCurrentUserWithProfile();
    const role = current?.profile?.role || "user";
    window.location.replace(getLoginDestination(redirectTo, role));
}

// SIGNUP + Welcome Email
async function signUp(email, password, fullName) {
    const { data, error } = await _supabase.auth.signUp({
        email,
        password,
        options: {
            data: {
                full_name: fullName || null
            },
            emailRedirectTo: 'https://metacarbonics.com/login.html'
        }
    });
    if (error) {
        if (error.message && error.message.toLowerCase().includes("already registered")) {
            throw new Error("This email is already registered. Try login, reset password, or resend verification.");
        }
        throw error;
    }

    // When email confirmation is disabled and session exists, profile can be created now.
    if (data.session?.user) {
        await ensureProfileForCurrentUser();
    }

    alert("Verification email sent. Please confirm your email before logging in.");
}

async function resendVerification(email) {
    const { error } = await _supabase.auth.resend({
        type: "signup",
        email,
        options: {
            emailRedirectTo: "https://metacarbonics.com/login.html"
        }
    });
    if (error) throw error;
    return true;
}

// PASSWORD RESET EMAIL
async function sendReset(email) {
    const { error } = await _supabase.auth.resetPasswordForEmail(email, {
        redirectTo: 'https://metacarbonics.com/reset-password.html',
    });
    if (error) throw error;
    alert("Password reset email sent.");
}

async function getCurrentUserWithProfile() {
    const {
        data: { user },
        error: userError
    } = await _supabase.auth.getUser();

    if (userError || !user) return null;

    const { data: profile, error: profileError } = await _supabase
        .from("profiles")
        .select("id, email, full_name, role, avatar_url")
        .eq("id", user.id)
        .maybeSingle();

    if (profileError) throw new Error("Your account profile could not be loaded. Please retry.");
    if (!profile?.role) throw new Error("Your account has no assigned role. Contact the MetaCarbonics BD administrator.");
    return {
        user,
        profile
    };
}

async function requestAccountDeletion(reason) {
    const current = await getCurrentUserWithProfile();
    if (!current?.user) {
        throw new Error("You must be logged in to request account deletion.");
    }

    const { user, profile } = current;

    const payload = {
        user_id: user.id,
        email: user.email,
        full_name: profile?.full_name || user.user_metadata?.full_name || null,
        reason: reason || null,
        status: "requested"
    };

    const { error } = await _supabase
        .from("account_deletion_requests")
        .insert([payload]);

    if (error) throw error;
    return true;
}

// Page and navigation checks can finish concurrently.
let loginPending = false;
function redirectToLogin() {
    if (loginPending) return;
    loginPending = true;
    const next = window.location.pathname + window.location.search + (window.location.hash || "");
    window.location.replace(`/login.html?reauth=1&next=${encodeURIComponent(next)}`);
}

// PROTECT PAGE
async function protectPage() {
    const { data: { session } } = await _supabase.auth.getSession();
    if (!session) {
        redirectToLogin();
        return null;
    }
    await ensureProfileForCurrentUser();
    startSessionGuards();
    return session.user;
}

// PROFILE PICTURE UPLOAD (Correct Version)
async function uploadAvatar(event) {
    const file = event.target.files[0];
    const { data: { user } } = await _supabase.auth.getUser();

    const fileExt = file.name.split('.').pop();
    const filePath = `${user.id}/${Date.now()}.${fileExt}`;

    const { error: uploadError } = await _supabase.storage
        .from('avatars')
        .upload(filePath, file);

    if (uploadError) throw uploadError;

    const { data } = _supabase.storage
        .from('avatars')
        .getPublicUrl(filePath);

    await _supabase.from('profiles')
        .update({ avatar_url: data.publicUrl })
        .eq('id', user.id);

    alert("Avatar updated!");
    location.reload();
}

// ADMIN DELETE USER
async function adminDeleteUser(userId) {
    const confirmDelete = confirm("Are you sure?");
    if (!confirmDelete) return;

    const { error } = await _supabase
        .from('profiles')
        .delete()
        .eq('id', userId);

    if (error) alert("Only admins can delete users.");
    else location.reload();
}

async function logout() {
    if (logoutInProgress) return;
    logoutInProgress = true;
    try {
        localStorage.setItem(
            FORCE_LOGOUT_KEY,
            JSON.stringify({ sourceTab: TAB_ID, at: Date.now(), reason: "manual" })
        );
    } catch (_err) {
        // Ignore storage failures and continue sign-out.
    }
    const { error } = await _supabase.auth.signOut({ scope: "local" });
    logoutInProgress = false;
    if (error) throw error;
    window.location.href = "/index.html";
}

function touchActivity() {
    const now = Date.now();
    if (now - lastActivityWrite < 5000) return;
    lastActivityWrite = now;
    try { localStorage.setItem(ACTIVITY_KEY, String(now)); } catch (_) { /* Keep the in-memory activity timestamp. */ }
}

async function forceLogout(reason) {
    if (logoutInProgress) return;
    logoutInProgress = true;
    clearInterval(inactivityInterval);
    inactivityInterval = null;
    try {
        await _supabase.auth.signOut({ scope: "local" });
    } finally {
        logoutInProgress = false;
        window.location.href = `/login.html?reason=${encodeURIComponent(reason || "session")}`;
    }
}

function startSessionGuards() {
    if (sessionGuardStarted) return;
    sessionGuardStarted = true;

    // Tabs share one Supabase session. Opening a tab must not revoke that session.
    touchActivity();

    const activityEvents = ["click", "keydown", "mousemove", "scroll", "touchstart"];
    activityEvents.forEach((eventName) => {
        window.addEventListener(eventName, touchActivity, { passive: true });
    });

    window.addEventListener("storage", (event) => {
        if (event.key === FORCE_LOGOUT_KEY && event.newValue) {
            try {
                const payload = JSON.parse(event.newValue);
                if (payload.sourceTab !== TAB_ID) {
                    forceLogout(payload.reason || "signed_out_elsewhere");
                }
            } catch (_err) {
                forceLogout("signed_out_elsewhere");
            }
        }
    });

    inactivityInterval = window.setInterval(() => {
        let last = lastActivityWrite;
        try { last = Number(localStorage.getItem(ACTIVITY_KEY) || lastActivityWrite); } catch (_) { /* Use in-memory activity. */ }
        if (!last) {
            touchActivity();
            return;
        }
        if (Date.now() - last >= INACTIVITY_LIMIT_MS) {
            try {
                localStorage.setItem(FORCE_LOGOUT_KEY, JSON.stringify({ sourceTab: TAB_ID, at: Date.now(), reason: "inactivity_10m" }));
            } catch (_) { /* Sign out this session even when storage is unavailable. */ }
            forceLogout("inactivity_10m");
        }
    }, 10000);
}

window.metaAuth = {
    getLoginDestination,
    getAuthErrorMessage,
    login,
    signUp,
    resendVerification,
    ensureProfileForCurrentUser,
    getCurrentUserWithProfile,
    requestAccountDeletion,
    startSessionGuards,
    sendReset,
    protectPage,
    redirectToLogin,
    uploadAvatar,
    adminDeleteUser,
    logout
};
