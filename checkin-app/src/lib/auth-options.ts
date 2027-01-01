import { NextAuthOptions } from "next-auth";
import { orgToday } from "@/lib/appSettings";
import type { JWT } from "next-auth/jwt";
import GoogleProvider from "next-auth/providers/google";
import CredentialsProvider from "next-auth/providers/credentials";
import { getToken } from "next-auth/jwt";
import { cookies as requestCookies } from "next/headers";
import { PrismaAdapter } from "@auth/prisma-adapter";
import type { AdapterAccount, AdapterUser } from "next-auth/adapters";
import type { AgeToCome } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { config, ORG_DOMAIN } from "@/lib/config";
import { evaluateMint, type MintMode } from "@/lib/impersonation";
import { recordLedger } from "@/lib/dev/ledger";
import { assignParticipantClaims } from "@/lib/authClaims";
import { hasKnownAge, NO_AGE_ON_FILE } from "@/lib/programAge";
import { ROLE_FLAGS, setRoleFlag, trustStatus } from "@/lib/roles";
import { enqueueRoleChanges } from "@/lib/changeNotices";
import { deliverOutbox } from "@/lib/emailOutbox";
import { addFoundingHouseholdLead, householdLeadIds } from "@/lib/household/leads";
import { householdWithMembership } from "@/lib/household/archived";
import { unarchiveOnSignIn } from "@/lib/household/archiveAction";
import { withAuroraResumeRetry } from "@/lib/auroraResumeRetry";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";
import { createPersonInHousehold, deletePerson } from "@/lib/person/householdCommands";
import { nameWrite } from "@/lib/person/name";
import { positionRefusalFor } from "@/lib/person/positionEligibility";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { type AuditActor, systemActor } from "@/lib/auditActor";
import { asksHouseholdQuestion } from "@/lib/household/joinQuestion";
import { type DbClient, withTx } from "@/lib/db-client";

// Stable id for the dev/local persona-mint credential flow.
export const PERSONA_MINT_PROVIDER_ID = "persona-mint";

// /signin?error= code for a first Google sign-in refused over an unverified email.
export const UNVERIFIED_EMAIL_SIGNIN_ERROR = "EmailNotVerified";

// ── NextAuth adapter: the Int ↔ string id boundary, in ONE place ─────────────
//
// NextAuth models every id as a string (its cuid default); our Person.id and
// Account.userId are Int, and the stock PrismaAdapter coerces nothing: a string
// id from createUser crashes linkAccount's Int `userId` column on every first
// Google sign-in. CI can't see that through flow tests, because these methods run
// ONLY inside the real Google OAuth callback — persona-mint / credentials sign-in
// (what flow tests exercise via loginAs) never touches the adapter, and the global
// prisma mock resolves any model name.
//
// So every user/account method the OAuth flow can reach is defined together below,
// and every id crosses through exactly one of the two converters — never an inline
// String()/parseInt(). A new adapter method that forgets them is the failure mode
// to guard against; auth-options-adapter.test.ts calls these directly (the only tier that reaches
// them) to hold that line.

// The stock adapter still backs the methods this flow never overrides (sessions,
// verification tokens); those operate on the real prisma client and touch no id
// boundary. `prisma.person` stays a plain, type-checked access on purpose — a
// cast would keep a stale model name tsc-green.
const baseAdapter = PrismaAdapter({
    ...(prisma as unknown as Record<string, unknown>),
    user: prisma.person,
}) as unknown as Record<string, unknown>;

// Int (DB) → string (NextAuth), filling the non-null email an AdapterUser needs.
const toAdapterUser = (u: { id: number; email: string | null }): AdapterUser =>
    ({ ...u, id: String(u.id), email: u.email ?? "" }) as AdapterUser;
// string (NextAuth) → Int (DB). NaN-safe; callers treat NaN as "no such id".
const toDbId = (id: string | number): number => (typeof id === "number" ? id : parseInt(id, 10));

// The address inside a Google id token, which NextAuth has already verified by this point.
function idTokenEmail(idToken: string | undefined): string | null {
    try {
        const { email } = JSON.parse(Buffer.from(idToken?.split(".")[1] ?? "", "base64url").toString());
        return typeof email === "string" ? email : null;
    } catch {
        return null;
    }
}

// Every participant must belong to a household (Participant.householdId is
// required), so new sign-ups get a single-person household they lead.
// `audit` says who is adding the person and why, for the rows of any mail alias the
// new email removes. Pass a tx client to join the caller's transaction.
export async function createParticipantWithHousehold(data: {
    name?: string | null;
    email?: string | null;
    image?: string | null;
    googleId?: string | null;
    emailVerified?: Date | null;
    ageStepPending?: boolean;
    dateOfBirth?: Date | null;
    isDeclaredAdult?: boolean;
    ageToCome?: AgeToCome | null;
}, audit: { actor: AuditActor; cause: string }, db: DbClient = prisma) {
    return withTx(db, async (tx) => {
        if (data.email) await removeAliasesForSignInEmail(tx, data.email, audit.actor, audit.cause);
        const household = await tx.household.create({
            data: { name: data.name?.trim() || "Household" },
        });
        const participant = await createPersonInHousehold(tx, household.id, {
            ...data,
            // ponytail: last manufactured name in the tree — a
            // provider/flow that supplies no name must not block sign-in; the
            // member can fix it later in their profile.
            name: nameWrite(data.name) ?? nameWrite(data.email?.split("@")[0]) ?? "Member",
        });
        await addFoundingHouseholdLead(tx, household.id, participant.id);
        return participant;
    });
}

// Every Person/Account id read or written by the OAuth flow lives in this one
// object, and every one of them goes through toAdapterUser / toDbId. Keep it that
// way: a method that touches an id without a converter is the bug this guards.
const patchedAdapter = {
    ...baseAdapter,

    // First Google sign-in also provisions the household (base createUser would
    // create only the Person). googleId rides along at runtime.
    createUser: async (user: Parameters<typeof createParticipantWithHousehold>[0]) =>
        toAdapterUser(await createParticipantWithHousehold(
            { ...user, ageStepPending: true },
            { actor: systemActor("system:google-sign-in"), cause: "first_sign_in" },
        )),

    getUser: async (id: string) => {
        const dbId = toDbId(id);
        if (isNaN(dbId)) return null;
        const user = await prisma.person.findUnique({ where: { id: dbId } });
        return user ? toAdapterUser(user) : null;
    },

    // NextAuth hands us the provider's email verbatim (Google's casing). The
    // stored value is lowercased on write, so the lookup key must be too — else
    // a differently-cased address misses the row and NextAuth mints a duplicate.
    // Read normalization mirrors the write extension.
    getUserByEmail: async (email: string) => {
        const user = await prisma.person.findUnique({ where: { email: normalizeEmail(email) } });
        return user ? toAdapterUser(user) : null;
    },

    getUserByAccount: async (key: { provider: string; providerAccountId: string }) => {
        const account = await prisma.account.findUnique({
            where: { provider_providerAccountId: key },
            include: { user: true },
        });
        return account?.user ? toAdapterUser(account.user) : null;
    },

    updateUser: async ({ id, ...data }: { id: string; name?: string | null; image?: string | null; emailVerified?: Date | null }) => {
        const user = await prisma.person.update({
            where: { id: toDbId(id) },
            // A provider that stops sending a name must not erase one already on file.
            // Never the email: the sign-in flow has no business changing who signs in as this person.
            data: { name: nameWrite(data.name), image: data.image, emailVerified: data.emailVerified },
        });
        return toAdapterUser(user);
    },

    deleteUser: async (id: string) => {
        await deletePerson(prisma, toDbId(id));
    },

    // The crash this whole boundary exists to prevent: the stock linkAccount
    // writes NextAuth's string userId straight into Account.userId (Int). Coerce
    // it, and map only our own columns so a provider's extra token fields can't
    // reach prisma.account.create.
    linkAccount: async (account: AdapterAccount) => {
        const userId = toDbId(account.userId);
        // NextAuth links any new Google account to a live session, whatever its address,
        // and that account then signs in as this person.
        if ((await trustStatus(prisma, userId)).isTrusted) {
            const person = await prisma.person.findUnique({ where: { id: userId }, select: { email: true } });
            const linking = idTokenEmail(account.id_token);
            if (!linking || !person?.email || normalizeEmail(linking) !== normalizeEmail(person.email)) {
                throw new Error("A trusted person's sign-in can only be linked from their email on file.");
            }
        }
        if (await asksHouseholdQuestion(prisma, userId)) {
            await prisma.person.update({ where: { id: userId }, data: { householdJoinPending: true } });
        }
        await prisma.account.create({
            data: {
                userId,
                type: account.type,
                provider: account.provider,
                providerAccountId: account.providerAccountId,
                refresh_token: account.refresh_token,
                access_token: account.access_token,
                expires_at: account.expires_at,
                token_type: account.token_type,
                scope: account.scope,
                id_token: account.id_token,
                session_state: (account.session_state ?? null) as string | null,
            },
        });
        return account;
    },
};

// Bootstrap isSysadmin emails — comma-separated list from env. A listed account is
// promoted to isSysadmin on sign-in only while the system has no sysadmin at all.
const BOOTSTRAP_SYSADMINS = (process.env.BOOTSTRAP_SYSADMINS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

/**
 * First-run bootstrap is open only while no sysadmin exists, and never for a person whose
 * isSysadmin was revoked before (setRoleFlag audits every revocation), so a revoke sticks.
 * Someone with an open household question waits for a sign-in after they answer: setRoleFlag
 * would refuse them, and its refusal here would fail the sign-in.
 */
async function isBootstrapOpen(personId: number): Promise<boolean> {
    const [sysadmins, revocations, refusal] = await Promise.all([
        prisma.personRole.count({ where: { role: "SYSADMIN" } }),
        prisma.auditLog.count({
            where: {
                tableName: "PersonRole",
                affectedEntityId: personId,
                newData: { path: ["isSysadmin"], equals: false },
            },
        }),
        positionRefusalFor(prisma, personId),
    ]);
    return sysadmins === 0 && revocations === 0 && refusal === null;
}

/** The household's lead ids for the age step, read only for a non-lead whose sign-up still owes an age. */
async function ageStepLeadIds(p: {
    ageStepPending: boolean; isHouseholdLead: boolean; householdId: number; dateOfBirth: Date | null; isDeclaredAdult: boolean;
}): Promise<number[] | undefined> {
    return p.ageStepPending && !p.isHouseholdLead && !hasKnownAge(p) ? householdLeadIds(prisma, p.householdId) : undefined;
}

/** Absolute session lifetime from sign-in; the 15-minute refresh never extends past it. */
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 8;
export const SESSION_EXPIRED = "Session expired";

export const authOptions: NextAuthOptions = {
    debug: config.isDevInstance(),
    adapter: patchedAdapter,
    providers: [
        GoogleProvider({
            clientId: config.googleClientId(),
            clientSecret: config.googleClientSecret(),
            allowDangerousEmailAccountLinking: true,
            authorization: {
                params: {
                    prompt: "select_account",
                    access_type: "offline",
                    response_type: "code"
                }
            },
            profile(profile) {
                return {
                    id: profile.sub,
                    name: profile.name,
                    email: profile.email,
                    image: profile.picture,
                    googleId: profile.sub
                }
            }
        }),
        // Persona-mint — the unified impersonation flow for dev + local
        // (docs/ops/dev-instance.md, "Impersonation").
        // Dead in prod by construction. Mints a real session AS the chosen persona, stamping an
        // inert `impersonatedBy` claim (display/audit only — no authz path reads it). The policy
        // lives in evaluateMint(); this provider just supplies the caller's claims and the target.
        // Local mints are the unauthenticated-caller case in evaluateMint.
        //
        // Registration gates on isDevInstance(), which fails safe to prod (unset CHECKIN_ENV
        // → 'prod'), matching the shared dev fence (lib/dev/guard.ts); evaluateMint
        // independently denies prod even if the provider somehow runs — both covered in
        // auth-options-authorize.test.ts.
        ...(config.isDevInstance() ? [
            CredentialsProvider({
                id: PERSONA_MINT_PROVIDER_ID,
                name: "Persona",
                credentials: {
                    personaId: { label: "Persona ID", type: "text" },
                    mode: { label: "Mode", type: "text" },
                },
                async authorize(credentials, req) {
                    const mode: MintMode =
                        credentials?.mode === "return" ? "return"
                        : credentials?.mode === "logout" ? "logout"
                        : "impersonate";

                    // The caller's *current* session — the security boundary. getToken decrypts the
                    // session cookie carried on this request; null when not signed in.
                    // The `req` NextAuth hands to a credentials authorize() has NO `cookies` field
                    // (only query/body/headers/method), and getToken reads req.cookies exclusively —
                    // it never parses the cookie header. Without the next/headers cookie store the
                    // caller always looks anonymous and every dev-instance mint is denied.
                    const callerToken = await getToken({
                        req: {
                            headers: req.headers,
                            cookies: await requestCookies(),
                        } as unknown as Parameters<typeof getToken>[0]["req"],
                        secret: config.nextAuthSecret(),
                    });

                    const decision = evaluateMint({
                        checkinEnv: config.checkinEnv(),
                        mode,
                        caller: callerToken
                            ? {
                                  email: callerToken.email,
                                  hd: callerToken.hd ?? null,
                                  emailVerified: callerToken.emailVerified ?? false,
                                  impersonatedBy: callerToken.impersonatedBy ?? null,
                              }
                            : null,
                    });
                    if (!decision.allowed) return null;
                    // The minted session inherits the caller's sign-in time (see the jwt callback).
                    const signedInAt = callerToken?.signedInAt ?? null;

                    // Logged-out preview: mint a synthetic guest session with NO participant. authz
                    // sees a logged-out visitor (no id/roles via the jwt callback's email guard); the
                    // inert impersonatedBy still credits the real human so "Return to me" works.
                    if (decision.guest) {
                        await recordLedger(
                            "impersonate",
                            decision.impersonatedBy ?? "unknown",
                            "logged out",
                        );
                        return {
                            id: "guest",
                            email: null,
                            name: "Logged out",
                            impersonatedBy: decision.impersonatedBy,
                            signedInAt,
                        };
                    }

                    // Resolve the target participant (fake data only — must already exist).
                    let dbParticipant;
                    if (mode === "return") {
                        dbParticipant = await prisma.person.findUnique({
                            where: { email: decision.targetEmail! },
                        });
                    } else {
                        const personaId = parseInt(String(credentials?.personaId ?? ""), 10);
                        if (isNaN(personaId)) return null;
                        // Restrict the mintable target to seeded @example.com personas (matches the
                        // dev-personas picker's filter) so a caller can never mint a real participant,
                        // even if one exists in the dev DB.
                        dbParticipant = await prisma.person.findFirst({
                            where: { id: personaId, email: { endsWith: "@example.com" } },
                        });
                    }
                    if (!dbParticipant) return null;

                    // Record the mint in the dev ledger (docs/ops/dev-instance.md, "The ledger"), attributed to
                    // the REAL human. impersonatedBy set → an impersonation (real human becomes a
                    // persona); null → a plain login (e.g. a local first-login as the persona).
                    const realActor = decision.impersonatedBy ?? dbParticipant.email ?? "unknown";
                    await recordLedger(
                        decision.impersonatedBy ? "impersonate" : "login",
                        realActor,
                        decision.impersonatedBy ? (dbParticipant.email ?? dbParticipant.name) : null,
                    );

                    return {
                        id: dbParticipant.id.toString(),
                        email: dbParticipant.email,
                        name: dbParticipant.name,
                        impersonatedBy: decision.impersonatedBy,
                        signedInAt,
                    };
                }
            })
        ] : [])
    ],
    secret: config.nextAuthSecret(),
    // Use our styled sign-in screen instead of NextAuth's bare default page.
    pages: {
        signIn: "/signin",
    },
    session: {
        strategy: "jwt",
        // Bound token lifetime so a stale or forgotten session cannot live for the
        // 30-day NextAuth default. The jwt callback below also re-syncs role flags
        // from the DB on every request so revocations take effect promptly.
        maxAge: SESSION_MAX_AGE_SECONDS,
        updateAge: 60 * 15,    // 15 minutes
    },
    callbacks: {
        // Runs before NextAuth links a Google account to the Person holding its email
        // (allowDangerousEmailAccountLinking), so a new link requires Google to have
        // verified that email. An account already linked keeps signing in as before.
        async signIn({ account, profile }) {
            if (account?.provider !== "google") return true;
            const linked = await prisma.account.findUnique({
                where: {
                    provider_providerAccountId: {
                        provider: account.provider,
                        providerAccountId: account.providerAccountId,
                    },
                },
                select: { id: true },
            });
            if (linked) return true;
            if ((profile as { email_verified?: boolean } | undefined)?.email_verified === true) return true;
            return `/signin?error=${UNVERIFIED_EMAIL_SIGNIN_ERROR}`;
        },
        async jwt({ token, user, account, profile }) {
            const now = Math.floor(Date.now() / 1000);
            if (user) {
                // A persona mint carries the caller's clock, so minting never extends a session.
                token.signedInAt = user.signedInAt ?? now;
            } else {
                // A token without this claim starts its clock now.
                token.signedInAt ??= now;
                if (now - token.signedInAt >= SESSION_MAX_AGE_SECONDS) {
                    // NextAuth's session route catches a jwt-callback error and clears the session
                    // cookie, so the person is signed out cleanly and lands on /signin.
                    throw new Error(SESSION_EXPIRED);
                }
            }
            // Capture Google's hosted-domain + email_verified claims on sign-in so the dev-instance
            // middleware can gate on verified org membership (docs/ops/dev-instance.md,
            // "Running the cloud dev instance").
            // Prefer the `hd` claim over string-matching the email suffix.
            if (account?.provider === "google" && profile) {
                const googleProfile = profile as { hd?: string; email_verified?: boolean };
                token.hd = googleProfile.hd ?? null;
                token.emailVerified = googleProfile.email_verified ?? false;
            }
            // Persona-mint: stamp the inert provenance claim (null clears it on "return to me").
            // On the cloud dev instance, carry the org gate claims onto the minted session so the
            // middleware still passes — every dev mint is by/returns to a verified org member
            // (enforced in evaluateMint), and the middleware must never read impersonatedBy.
            if (account?.provider === PERSONA_MINT_PROVIDER_ID && user) {
                token.impersonatedBy = (user as { impersonatedBy?: string | null }).impersonatedBy ?? null;
                if (config.checkinEnv() === "dev") {
                    token.hd = ORG_DOMAIN;
                    token.emailVerified = true;
                }
            }
            // Guard on `user.email`: a synthetic guest mint (logged-out preview) returns a user with
            // no email, so it resolves no participant and the token carries no id/roles — authz sees
            // a logged-out visitor, while the persona-mint block above still stamped the gate claims
            // + impersonatedBy so the dev gate passes and "Return to me" works.
            if (user?.email) {
                // Normalize the lookup key to match the lowercased stored value;
                // Google's casing is otherwise passed through verbatim.
                const email = normalizeEmail(user.email);
                const dbParticipant = await withAuroraResumeRetry(() => prisma.person.findUnique({
                    where: { email },
                    include: {
                        toolStatuses: {
                            select: {
                                toolId: true,
                                level: true
                            }
                        },
                        // Program ids led — drives the client program-ops row gate.
                        programsLed: { select: { id: true } },
                        // One row on an unfinished program makes a Program Volunteer (Treehouse Volunteer input).
                        programVolunteers: { where: { program: { phase: { not: "FINISHED" } } }, select: { programId: true }, take: 1 },
                        // Everyone with no age on file: the lead's notice, and the ages they must give.
                        household: { include: { orgMembership: true, householdMembers: { where: NO_AGE_ON_FILE, select: { id: true, name: true, ageToCome: true }, orderBy: { id: "asc" } } } },
                        // Source of truth for the five authority claims (assignParticipantClaims).
                        roles: { select: { role: true } }
                    }
                }));

                if (dbParticipant) {
                    if (
                        !dbParticipant.isSysadmin &&
                        dbParticipant.email &&
                        BOOTSTRAP_SYSADMINS.includes(dbParticipant.email.toLowerCase()) &&
                        (await isBootstrapOpen(dbParticipant.id))
                    ) {
                        // System bypass: bootstrap self-promotion off an env-configured
                        // allowlist, not a user-initiated authority-matrix request — there is
                        // no actor to check against, only a trusted source deciding its own grant.
                        // setRoleFlag writes the grant's AuditLog row under this system actor.
                        const personId = dbParticipant.id;
                        const emails = await prisma.$transaction(async (tx) => {
                            const granted = await setRoleFlag(tx, personId, "isSysadmin", true, { system: "system:bootstrap-sysadmin" });
                            return granted.auditId === null ? [] : enqueueRoleChanges(tx, [{ personId, flag: "isSysadmin", on: true, changeId: granted.auditId }]);
                        });
                        await deliverOutbox(emails);
                        dbParticipant.isSysadmin = true;
                        // Claims derive from `roles`, not the mirror column — push the grant
                        // into the in-memory list so this same-request sign-in gets it too.
                        dbParticipant.roles.push({ role: "SYSADMIN" });
                    }

                    // Row security returns an archived household as null. A member's own sign-in
                    // unarchives it; a dev impersonating them does not.
                    if (!dbParticipant.household && !token.impersonatedBy) {
                        await withAuroraResumeRetry(() => unarchiveOnSignIn(dbParticipant.householdId, dbParticipant.id));
                    }
                    dbParticipant.household ??= { ...await householdWithMembership(dbParticipant.householdId), householdMembers: [] };
                    // Stamp authority claims, applying the household login gate (a board
                    // "Deny Membership" forces denied=true and strips every role flag).
                    assignParticipantClaims(token, { ...dbParticipant, householdLeadIds: await ageStepLeadIds(dbParticipant) }, await orgToday());
                }
            } else if (token.id) {
                // On every subsequent request (no `user` present), re-sync authority
                // flags from the DB so role grants/revocations take effect without
                // waiting for the token to expire. Flags read only at sign-in would let
                // a revoked isSysadmin/isKeyholder keep their privileges (including the
                // /api/roles endpoint) for up to SESSION_MAX_AGE_SECONDS.
                const dbParticipant = await withAuroraResumeRetry(() => prisma.person.findUnique({
                    where: { id: token.id as number },
                    include: {
                        toolStatuses: {
                            select: {
                                toolId: true,
                                level: true
                            }
                        },
                        // Program ids led — drives the client program-ops row gate.
                        programsLed: { select: { id: true } },
                        // One row on an unfinished program makes a Program Volunteer (Treehouse Volunteer input).
                        programVolunteers: { where: { program: { phase: { not: "FINISHED" } } }, select: { programId: true }, take: 1 },
                        // Everyone with no age on file: the lead's notice, and the ages they must give.
                        household: { include: { orgMembership: true, householdMembers: { where: NO_AGE_ON_FILE, select: { id: true, name: true, ageToCome: true }, orderBy: { id: "asc" } } } },
                        // Source of truth for the five authority claims (assignParticipantClaims).
                        roles: { select: { role: true } }
                    }
                }));

                if (!dbParticipant) {
                    // Account no longer exists — return an empty token so every
                    // downstream authorization check fails closed. The cast is
                    // deliberate: JWT requires `id`, and omitting it is the point.
                    return {} as JWT;
                }

                // A changed email unlinks the person's sign-ins, so a session minted under
                // the old address ends too.
                if (normalizeEmail(dbParticipant.email ?? "") !== normalizeEmail(token.email ?? "")) {
                    return {} as JWT;
                }

                // Re-stamp claims on every request so a board "Deny Membership" takes effect
                // within the token's refresh window (updateAge), not only at next sign-in.
                // assignParticipantClaims forces denied=true and clears all roles when DENIED.
                dbParticipant.household ??= { ...await householdWithMembership(dbParticipant.householdId), householdMembers: [] };
                assignParticipantClaims(token, { ...dbParticipant, householdLeadIds: await ageStepLeadIds(dbParticipant) }, await orgToday());
            }
            return token;
        },
        async session({ session, token }) {
            if (session.user) {
                session.user.id = token.id;
                session.user.denied = token.denied ?? false;
                session.user.householdJoinPending = token.householdJoinPending ?? false;
                session.user.ageStepPending = token.ageStepPending ?? false;
                session.user.householdAgeMissing = token.householdAgeMissing ?? false;
                session.user.agesToCome = token.agesToCome ?? [];
                for (const flag of ROLE_FLAGS) {
                    session.user[flag] = token[flag];
                }
                session.user.householdId = token.householdId;
                session.user.householdLead = token.householdLead ?? false;
                session.user.ageBand = token.ageBand ?? "unknown";
                session.user.programsLed = token.programsLed ?? [];
                session.user.toolStatuses = token.toolStatuses || [];
                session.user.impersonatedBy = token.impersonatedBy ?? null;
                // Surface the org-gate claims so dev-only server actions (assertDevActor) can
                // re-verify the caller is a verified org member without re-decoding the JWT.
                session.user.hd = token.hd ?? null;
                session.user.emailVerified = token.emailVerified ?? false;
                // ops-stg access gate escape hatch — see lib/config.ts isStagingAccessAllowed.
                session.user.canAccessStaging = token.canAccessStaging ?? false;
                // Treehouse Volunteer inputs (lib/volunteer.ts).
                session.user.isProgramVolunteer = token.isProgramVolunteer ?? false;
                session.user.isVolunteerFamily = token.isVolunteerFamily ?? false;
                session.user.isActiveOrgMember = token.isActiveOrgMember ?? false;
            }
            return session;
        }
    }
}
