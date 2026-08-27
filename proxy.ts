import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { AUTH_CONFIG } from "@/lib/config";
import { mintTokenHash } from "@/lib/magicLink";

/**
 * Email login is disabled for now (it kept failing whenever the Supabase
 * project was paused). Every visitor without a session is transparently
 * signed into this one shared account instead, so `currentUser()`/`auth.uid()`
 * still resolve everywhere downstream (RLS, `user_id` NOT NULL columns) — the
 * app just never shows anyone a login screen. /login and the magic-link
 * routes still work if someone signs in as themselves (e.g. the admin, to
 * reach /admin, which checks ADMIN_EMAIL independently of this).
 */
const SHARED_VISITOR_EMAIL = "shared-visitor@login-disabled.local";

/**
 * Gate every route behind a Supabase session, and refresh that session on the
 * way through so it doesn't expire mid-visit.
 *
 * `middleware.ts` was renamed to `proxy.ts` in Next 16; the function must be
 * named `proxy`. Note the Next docs' warning that a matcher change can
 * silently drop coverage — so the API routes that do real work verify the
 * session themselves as well, rather than trusting this alone.
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (AUTH_CONFIG.PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.next();
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    // Fail closed: an unconfigured deployment must not serve the app openly.
    return new NextResponse("Authentication is not configured.", { status: 500 });
  }

  // Cookies set during session refresh have to land on BOTH the request (so
  // downstream handlers see the fresh session) and the response (so the
  // browser stores it).
  let response = NextResponse.next({ request });

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  // getUser() revalidates against Supabase — unlike getSession(), which only
  // decodes whatever cookie the browser sent and is therefore spoofable.
  //
  // A network fault here throws rather than returning `{ user: null }`. Left
  // unhandled that propagates out of the proxy, so a transient Supabase
  // outage turns every route in the app into an opaque 500 with nothing in
  // the logs identifying auth as the cause. Caught and treated as "not
  // signed in": falls through to the shared-visitor sign-in below, and the
  // reason is recorded either way.
  let user = null;
  try {
    ({
      data: { user },
    } = await supabase.auth.getUser());
  } catch (err) {
    console.error(
      `[proxy] session check failed for ${pathname}:`,
      err instanceof Error ? err.message : err
    );
  }

  if (!user) {
    try {
      const tokenHash = await mintTokenHash(SHARED_VISITOR_EMAIL);
      const { data, error } = await supabase.auth.verifyOtp({
        type: "magiclink",
        token_hash: tokenHash,
      });
      if (error) throw error;
      user = data.user;
    } catch (err) {
      console.error(
        `[proxy] shared-visitor sign-in failed for ${pathname}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  if (!user) {
    // Fail closed: same posture as the missing-env-var case above.
    return new NextResponse("Authentication is temporarily unavailable.", { status: 500 });
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
