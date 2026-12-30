import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { User } from "../shared/types.ts";
import { api, ApiError, PERMISSIONS_EVENT } from "./api.ts";
import { subscribeLive } from "./live.ts";
import { nativeHost } from "./host.ts";
import { forgetAll } from "./remember.ts";

interface AuthState {
  user: User | null;
  loading: boolean;
  /** Native app: the server did not answer at start, so it is not known who is signed in. */
  unreachable: boolean;
  /** Asks again who is signed in. */
  retry: () => void;
  /** Short message shown after the role or visibility changed under the user. */
  notice: string | null;
  dismissNotice: () => void;
  login: (email: string, password: string, turnstileToken: string | null, remember?: boolean) => Promise<void>;
  register: (
    email: string,
    password: string,
    termsVersion: string | null,
    turnstileToken: string | null,
    tips?: boolean,
    remember?: boolean,
  ) => Promise<void>;
  acceptTerms: (version: string) => Promise<void>;
  /** Marks the welcome steps done (finished or skipped). */
  finishOnboarding: () => Promise<void>;
  logout: () => Promise<void>;
  /** Native app only: sign in through the system browser. */
  nativeSignIn: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

/** Everything about a user that changes what the UI may show. */
function permissionKey(u: User): string {
  return JSON.stringify([
    u.role,
    u.can_see_money,
    u.viewer_scope ?? null,
    [...(u.client_ids ?? [])].sort(),
    u.terms_pending ?? null,
    u.plan,
  ]);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [unreachable, setUnreachable] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const userRef = useRef<User | null>(null);
  userRef.current = user;

  const check = useCallback(() => {
    api
      .me()
      .then(({ user }) => {
        setUser(user);
        setUnreachable(false);
      })
      .catch((e) => {
        // A native app is still signed in while it is offline: no sign-in screen then.
        if (nativeHost()) setUnreachable(!(e instanceof ApiError && e.status === 401));
        if (!(e instanceof ApiError && e.status === 401)) {
          console.error("Session check failed:", e);
        }
        setUser(null);
      })
      .finally(() => setLoading(false));
  }, []);
  useEffect(check, [check]);

  // Re-read the role after a 403 or a live change: the owner may have changed
  // it (or the viewer's client list, or the money switch) while this tab was open.
  const refreshing = useRef(false);
  const refresh = useCallback(async () => {
    const before = userRef.current;
    if (!before || refreshing.current) return;
    refreshing.current = true;
    try {
      const { user: next } = await api.me();
      if (permissionKey(next) !== permissionKey(before)) {
        setUser(next);
        setNotice("Your permissions changed");
      } else if (
        next.team_size !== before.team_size ||
        next.display_name !== before.display_name ||
        next.avatar !== before.avatar ||
        next.avatar_tone !== before.avatar_tone
      ) {
        // Someone joined or left: team features appear or go (src/features.ts), no notice.
        setUser(next);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setUser(null);
      // anything else is transient; the next signal retries
    } finally {
      refreshing.current = false;
    }
  }, []);

  const signedIn = Boolean(user);
  useEffect(() => {
    if (!signedIn) return;
    window.addEventListener(PERMISSIONS_EVENT, refresh);
    // The signed-in user (role, plan, team size, onboarding): account changes only.
    const off = subscribeLive(() => void refresh(), ["account"]);
    return () => {
      window.removeEventListener(PERMISSIONS_EVENT, refresh);
      off();
    };
  }, [signedIn, refresh]);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(id);
  }, [notice]);

  const login = useCallback(async (email: string, password: string, turnstileToken: string | null, remember = false) => {
    const { user } = await api.login(email, password, turnstileToken, remember);
    setUser(user);
  }, []);

  const register = useCallback(
    async (
      email: string,
      password: string,
      termsVersion: string | null,
      turnstileToken: string | null,
      tips = false,
      remember = false,
    ) => {
      const { user } = await api.register(email, password, termsVersion, turnstileToken, tips, remember);
      setUser(user);
    },
    [],
  );

  const finishOnboarding = useCallback(async () => {
    const { user } = await api.finishOnboarding();
    setUser(user);
  }, []);

  const acceptTerms = useCallback(async (version: string) => {
    const { user } = await api.acceptTerms(version);
    setUser(user);
  }, []);

  const logout = useCallback(async () => {
    await (nativeHost()?.signOut() ?? api.logout());
    forgetAll();
    setUser(null);
    setNotice(null);
  }, []);

  const nativeSignIn = useCallback(async () => {
    await nativeHost()?.signIn();
    const { user } = await api.me();
    setUser(user);
  }, []);

  return (
    <AuthContext.Provider
      value={{ user, loading, unreachable, retry: check, notice, dismissNotice: () => setNotice(null), login, register, acceptTerms, finishOnboarding, logout, nativeSignIn }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
