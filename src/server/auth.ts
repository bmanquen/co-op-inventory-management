// People sign in with a 6-digit code sent by email (Better Auth's emailOTP), and the app sends the session
// token as `Authorization: Bearer …` (bearer), as it sent the team code. People belong to organizations
// (organization): a vendor such as Off By One owns its products. Users, sessions and organizations are
// tables in the same Turso database, made by `migrate` in db.ts.
import type { Client } from '@libsql/client/web';
import { betterAuth } from 'better-auth';
import { bearer, emailOTP, organization } from 'better-auth/plugins';
import { dialect } from './db';

export type Auth = ReturnType<typeof makeAuth>;
export type AuthOptions = {
  secret: string;
  // Sends the code; tests keep it instead.
  send: (email: string, code: string) => Promise<void>;
  // A fixed code for one address (App Store review), or for every address in tests.
  fixedCode?: (email: string) => string | undefined;
  // Web pages, besides the API's own origin, that may sign in: the local web app in dev and tests.
  origins?: (req?: Request) => string[];
};

export const makeAuth = (db: Client, { secret, send, fixedCode, origins }: AuthOptions) =>
  betterAuth({
    secret,
    // No baseURL: the origin is the request's, so the web app on the same origin passes the CSRF check.
    // api.ts hands the handler requests without /api, so it answers the same behind /api and at the root.
    basePath: '/auth',
    trustedOrigins: origins,
    database: { dialect: dialect(db), type: 'sqlite' },
    // Lasts 60 days and renews when used, so a phone left in a drawer over a holiday stays signed in.
    session: { expiresIn: 60 * 86400, updateAge: 86400 },
    // Apple requires deleting an account from inside the app.
    user: { deleteUser: { enabled: true } },
    // In the database, since Workers isolates don't share memory: someone can't ask for codes in a loop.
    rateLimit: { enabled: true, storage: 'database', modelName: 'rate_limit', customRules: { '/email-otp/send-verification-otp': { window: 60, max: 3 } } },
    advanced: { ipAddress: { ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for'] } },
    plugins: [
      emailOTP({
        // Only people a business added can sign in; anyone else gets no code.
        disableSignUp: true,
        expiresIn: 600,
        allowedAttempts: 5,
        storeOTP: 'hashed',
        generateOTP: ({ email }) => fixedCode?.(email),
        sendVerificationOTP: ({ email, otp }) => send(email, otp),
      }),
      organization({ allowUserToCreateOrganization: false }),
      bearer(),
    ],
  });

// Resend's REST API with fetch, so the Workers bundle needs no SDK.
export const resend = (key: string, from: string) => async (to: string, code: string) => {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from,
      to,
      subject: `${code} is your Consign code`,
      text: `Your Consign sign-in code is ${code}. It works once, for 10 minutes.\n\nIf you didn’t ask for it, ignore this email.`,
    }),
  });
  if (!res.ok) throw new Error(`Resend answered ${res.status}`);
};
