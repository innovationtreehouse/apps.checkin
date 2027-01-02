import { useRef, useState } from 'react';
import { useOrgTime } from "@/components/TimezoneProvider";
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { useDisclosure } from '@mantine/hooks';
import { errorMessage, HttpError, invalidateLoads, showError, showSuccess } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { type AgeFacts, checkProgramAge } from '@/lib/programAge';
import { ASK_LEAD_FOR_OWN_AGE, mayDeclareAges } from '@/lib/person/adultDob';
import { aggregateEnrollOutcomes, buildShopifyCheckoutUrl, findRepeatPayments, type EnrollOutcome, type RepeatPayment } from './enroll';
import { checkoutVariantId } from '@/lib/programs/variants';
import { isFreeAtMemberPrice } from '@/lib/programs/freePlace';
import type { EnrollmentClosedBy } from '@/lib/programs/saleState';
import { SYSADMIN_OR_BOARD, hasAnyRole } from '@/lib/roleChecks';
import { useLeadMustPay } from '@/hooks/useLeadMustPay';
import { useIsLocalInstance, useShopifyStoreDomain } from '@/components/EnvProvider';

export type ProgramDetail = {
  id: number;
  name: string;
  startAt: string | null;
  endAt: string | null;
  leadMentorId: number | null;
  leadMentor?: { name: string | null; email: string } | null;
  // Absent for non-enrolled callers (route gates the roster); only their own
  // household's rows arrive when enrolled, which is all the "already enrolled"
  // check below needs.
  participants?: { personId: number, status?: string, person?: { name: string | null, householdId: number } }[];
  _count?: { participants?: number };
  phase: string;
  maxParticipants: number | null;
  enrollmentStatus: string;
  // Server-derived: why a new claim would be refused, null when open.
  enrollmentClosedBy: EnrollmentClosedBy | null;
  orgMemberPriceCents: number | null;
  nonOrgMemberPriceCents: number | null;
  // Single-pool model: the ONE variant for both tiers — member pricing comes
  // from a checkout-time discount code (see handleEnroll), not a separate variant.
  shopifyVariantId: string | null;
  claimantShopifyVariantId?: string | null;
  minAge: number | null;
  maxAge: number | null;
  orgMemberOnly: boolean;
  // Server-computed, session callers only (route.ts) — undefined for an
  // anonymous caller or an older cached response. viewerMemberPricingEligible
  // is the pricing-relevant flag: a current member whose membership ends
  // before this program's coverage date (endAt, else startAt) is NOT eligible
  // for member pricing even though viewerIsMember is true.
  viewerIsMember?: boolean;
  viewerMemberPricingEligible?: boolean;
  // False while no lead of the viewer's household is a known adult: nobody in it enrolls.
  viewerHasAdultLead?: boolean;
  // The viewer's household members whose place cost nothing, for an adult lead to give up.
  viewerZeroPricePlaces?: number[];
  // The one date every reservation on this run must be confirmed by.
  confirmationDeadline?: string | null;
  // Server-computed for a session caller: the viewer is one of the program's administrators.
  viewerAdministers?: boolean;
};

type HouseholdMember = { id: number; name: string | null; dateOfBirth: string | null; isDeclaredAdult?: boolean; ageToCome?: AgeFacts['ageToCome']; isHouseholdLead?: boolean };
type HouseholdAnswer = { household: { householdMembers?: HouseholdMember[] } | null };
type CheckoutPlan = { enrolledIds: number[]; variantId: string; storeDomain: string | undefined; mockPay: boolean };
/** Who was refused and why, and the checkout for the rest (null when nobody was accepted). */
export type RefusedPause = { refusals: { name: string; reason: string }[]; accepted: string[]; plan: CheckoutPlan | null };
type IntakeAnswer = { hasEmergencyContact?: boolean };

/** A write's refusal as an outcome, so one member's refusal doesn't stop the rest. Anything else still throws. */
async function attempt<T>(write: Promise<T>): Promise<{ status: number; data?: T; error?: string }> {
  try {
    return { status: 200, data: await write };
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, error: e.message };
    throw e;
  }
}

/** Program load, household picker state and the enroll / payment-plan actions for the program page. */
export function useProgramEnrollment(id: string) {
  const { today } = useOrgTime();
  const { data: session, status, update: updateSession } = useSession();
  const router = useRouter();
  // /signin validates callbackUrl and returns the visitor here once signed in.
  const signInToProgram = () => router.push(`/signin?callbackUrl=${encodeURIComponent(`/programs/${id}`)}`);
  const isLocalInstance = useIsLocalInstance();
  const shopifyStoreDomain = useShopifyStoreDomain();

  const programLoad = useLoad<ProgramDetail>(`/api/programs/${id}`);
  const program = programLoad.data;
  // The member price is $0 and the server says this household gets it, so its places cost nothing.
  const memberPlaceFree = !!program && isFreeAtMemberPrice(program) && program.viewerMemberPricingEligible === true;
  const [enrolling, setEnrolling] = useState(false);
  // A second click lands before React re-renders the disabled button, so the in-flight check is a ref.
  const writing = useRef(false);
  const [successMessage, setSuccessMessage] = useState("");
  const [planKind, setPlanKind] = useState<string | null>(null);
  const [confirmPlanOpened, { open: openConfirmPlan, close: closeConfirmPlan }] = useDisclosure(false);
  const [repeatPayments, setRepeatPayments] = useState<RepeatPayment[]>([]);
  const [refusedPause, setRefusedPause] = useState<RefusedPause | null>(null);

  const [showEnrollmentSelection, setShowEnrollmentSelection] = useState(false);
  const [selectedParticipantIds, setSelectedParticipantIds] = useState<number[]>([]);
  const [showIntake, setShowIntake] = useState(false);
  // An unknown age sees no payment surface; it is given first, in the intake panel or by a household lead.
  const ageUnknown = !!session && session.user.ageBand !== 'adult' && session.user.ageBand !== 'youth';

  // Whether an unknown age is the viewer's own to give depends on who leads the household.
  const checksAgeSetter = ageUnknown && !session.user.householdLead;
  const householdLoad = useLoad<HouseholdAnswer>(showEnrollmentSelection || checksAgeSetter ? '/api/household' : null);
  const checkingAgeSetter = checksAgeSetter && !householdLoad.data && !householdLoad.error;
  const leadMustAddAge = ageUnknown && !!householdLoad.data
    && !mayDeclareAges(session.user.id, (householdLoad.data.household?.householdMembers ?? []).filter((m) => m.isHouseholdLead).map((m) => m.id));
  const ownStatus = program?.participants?.find((p) => p.personId === session?.user.id)?.status;
  const leadMustPay = useLeadMustPay(showEnrollmentSelection || ownStatus === 'PENDING' || ownStatus === 'RESERVED');
  // A lead pays for a relative's unpaid place; a sysadmin or the Board may only request a scholarship or payment plan for it.
  const actsForRelatives = !!session?.user.householdLead || hasAnyRole(session?.user, SYSADMIN_OR_BOARD);
  // Emergency contact isn't in /api/household; the process-free intake state has it.
  const intakeLoad = useLoad<IntakeAnswer>(showEnrollmentSelection ? '/api/household/intake' : null);

  const viewerIsLead = householdLoad.data?.household?.householdMembers?.some((m) => m.id === session?.user.id && m.isHouseholdLead) ?? false;
  // The intake save refuses a non-lead, so one who may set their own age does it on their profile.
  const addsAgeOnProfile = ageUnknown && !!householdLoad.data && !leadMustAddAge && !viewerIsLead;
  /** Whether checkout would refuse the viewer this member's unpaid place. */
  const leadMustPayFor = (personId: number) => personId === session?.user.id ? leadMustPay === true : !viewerIsLead;

  // Why a member can't be enrolled. Shared by the setup check and the row render
  // so an ineligible member is never selected and then POSTed.
  const enrollBlock = (member: HouseholdMember): { reason: 'enrolled' | 'pending' | 'leadPays' | 'age' | 'dob' | 'lead' | null; label: string } => {
    // Only a known adult may commit THEMSELVES to a program and its charge — the
    // enroll route refuses the rest, so the viewer's own row must never offer it.
    const viewer = session?.user;
    const selfBlocked = member.id === viewer?.id && viewer?.ageBand !== 'adult';
    const enrolledRow = (program?.participants ?? []).find(p => p.personId === member.id);
    // PENDING = payment still owed: SELECTABLE, so the household can re-run
    // checkout to finish paying (the participants POST 409s and
    // aggregateEnrollOutcomes folds a 409 back into the checkout set — the same
    // idempotent path as a double-click). Anything else is locked: ACTIVE, or no
    // status at all because this viewer may not see payment status.
    if (enrolledRow) {
        // A reservation is confirmed or declined, never enrolled over.
        if (enrolledRow.status === 'RESERVED') return { reason: 'enrolled', label: 'Reserved' };
        if (enrolledRow.status !== 'PENDING') return { reason: 'enrolled', label: 'Enrolled' };
        if (selfBlocked) return { reason: 'dob', label: 'DOB missing' };
        if (leadMustPayFor(member.id)) {
            // Selectable only by someone who may still request a scholarship or payment plan for the place.
            const mayRequestPlan = member.id === viewer?.id || actsForRelatives;
            return { reason: mayRequestPlan ? 'pending' : 'leadPays', label: 'A household lead must pay for this place' };
        }
        return { reason: 'pending', label: 'Not paid yet — select to pay now' };
    }
    if (!program) return { reason: null, label: '' };
    // Only a lead enrolls another member, and only a lead receives that member's age.
    if (member.id !== viewer?.id && !viewerIsLead) return { reason: 'lead', label: 'A household lead must enroll them' };
    if (member.id === viewer?.id && leadMustAddAge) return { reason: 'lead', label: ASK_LEAD_FOR_OWN_AGE };
    // Same eligibility rule as the enroll route: a declared over-25 adult clears
    // a youth minimum like "16 and up" without a DOB on file.
    const check = checkProgramAge({ ...member, ageToCome: member.ageToCome }, { minAge: program.minAge, maxAge: program.maxAge, asOf: program.startAt ?? today() });
    if (!check.ok) return { reason: check.reason, label: check.label };
    // An unverifiable age keeps the 'dob' reason so the row still routes into the
    // intake panel, where a DOB or "over 25" can be set.
    if (selfBlocked) {
      return viewer?.ageBand === 'youth'
        ? { reason: 'lead', label: 'A household lead must enroll you' }
        : { reason: 'dob', label: 'DOB missing' };
    }
    return { reason: null, label: '' };
  };
  const canSelect = (member: HouseholdMember) => { const { reason } = enrollBlock(member); return reason === null || reason === 'pending'; };

  const household = householdLoad.data?.household;
  const householdMembers: HouseholdMember[] = !householdLoad.data ? []
    : household?.householdMembers ?? (session ? [{ id: session.user.id, name: "Myself", dateOfBirth: null }] : []);
  const memberName = (personId: number) => householdMembers.find((m) => m.id === personId)?.name || 'One household member';
  // After an intake save the picker waits for the re-read, so it never shows the household as it was.
  const [refreshingHousehold, setRefreshingHousehold] = useState(false);
  const loadingHousehold = refreshingHousehold || (!householdLoad.data && !householdLoad.error) || (!intakeLoad.data && !intakeLoad.error);
  // The enroll routes don't check the emergency contact, so a probe that can't answer blocks enrolment.
  const householdError = householdLoad.error ?? intakeLoad.error;
  const householdErrorWhat = householdLoad.error ? "your household" : "your emergency contact";
  const reloadHousehold = () => Promise.all([householdLoad.reload(), intakeLoad.reload()]);
  const hasValidEmergencyContact = intakeLoad.data?.hasEmergencyContact === true;
  // A held place the viewer can't pay for stays selectable, for a scholarship or payment-plan request.
  const payBlocked = householdMembers.some((m) => selectedParticipantIds.includes(m.id) && enrollBlock(m).reason === 'pending' && leadMustPayFor(m.id));
  // An unpaid place only a lead can pay for counts: household setup wouldn't unblock it.
  const hasEnrollable = householdMembers.some((m) => canSelect(m) || enrollBlock(m).reason === 'leadPays');
  // The intake save refuses a household member who isn't a lead, so they are not offered the form.
  const maySaveSetup = !household || viewerIsLead;
  // A freshly-signed-in user with no enrollable participant or no emergency contact is offered setup instead of a dead end.
  const needsSetup = !leadMustAddAge && (ageUnknown || (!!householdLoad.data && maySaveSetup && (!hasEnrollable || !hasValidEmergencyContact)));
  const leadMustAddContact = !ageUnknown && !!householdLoad.data && !maySaveSetup && !hasValidEmergencyContact;

  const startEnrollmentProcess = () => {
    if (!session) {
      signInToProgram();
      return;
    }
    if (addsAgeOnProfile) {
      router.push('/profile');
      return;
    }
    // Nobody is pre-checked: enrolling creates a PENDING row and a payment
    // obligation, so each participant must be an explicit click — including
    // the account holder, the easiest person to enroll by accident.
    setSelectedParticipantIds([]);
    setShowEnrollmentSelection(true);
    // With the household unread, the picker shows the failure and its retry instead of the form.
    if (ageUnknown && !householdLoad.error) setShowIntake(true);
  };

  // Back from the first-time intake panel: re-read the household so the new
  // member and emergency contact show in the normal member-select.
  const handleIntakeSaved = async () => {
    setShowIntake(false);
    setSelectedParticipantIds([]);
    setRefreshingHousehold(true);
    try {
      // Intake just set a DOB or the over-25 flag. Re-stamp the session so the
      // ageBand claim reflects it NOW — the jwt callback refreshes on its own
      // schedule, and this is the one flow where waiting would leave a member who
      // just proved their age still blocked from enrolling.
      await Promise.all([updateSession(), reloadHousehold()]);
    } finally {
      setRefreshingHousehold(false);
    }
  };

  const handleRequestPaymentPlan = async () => {
    if (!session) return signInToProgram();
    if (selectedParticipantIds.length === 0) return;
    if (!planKind) return;
    if (writing.current) return;
    writing.current = true;
    closeConfirmPlan();
    setEnrolling(true);

    const errors: string[] = [];
    let anyRequested = false;

    try {
      for (const personId of selectedParticipantIds) {
        const enrollRes = await attempt(api(`/api/programs/${id}/participants`, {
          method: 'POST',
          body: JSON.stringify({ personId }),
          invalidate: false,
        }));

        // A 409 means the row already exists; the plan route decides whether it can take a request.
        if (enrollRes.status !== 200 && enrollRes.status !== 409) {
          errors.push(enrollRes.error ?? "Failed to start enrollment.");
          continue;
        }

        const res = await attempt(api(`/api/programs/${id}/request-payment-plan`, {
          method: 'POST',
          // One choice covers the whole selected batch: the ask is the household's
          // situation, not the individual participant's.
          body: JSON.stringify({ personId, kind: planKind }),
          invalidate: false,
        }));

        if (res.status === 200) {
          anyRequested = true;
        } else if (enrollRes.status === 200 && res.status >= 500) {
          errors.push("Enrolled as pending, but failed to alert the Scholarship Review Team for one household member. Please email them directly.");
        } else {
          const name = householdMembers.find((m) => m.id === personId)?.name ?? "One household member";
          errors.push(res.status < 500
            ? `${name}: ${res.error ?? "This request can't go ahead."}`
            : `${name}: We couldn't send your request to the Scholarship Review Team. Please email them directly.`);
        }
      }

      if (anyRequested) {
        showSuccess("Requested! Please check your email for communication from the Scholarship Review Team.");
      }
      errors.forEach((e) => showError(e));
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      invalidateLoads();
      writing.current = false;
      setEnrolling(false);
    }
  };

  /** Checks out exactly these children: mock payment on a local instance, else the Shopify redirect. True when leaving the page. */
  const goToCheckout = async ({ enrolledIds, variantId, storeDomain, mockPay }: CheckoutPlan): Promise<boolean> => {
    // Every checkout starts at the server: it refuses a checkout naming
    // someone outside the household (400) or from someone who can't pay for it (403), and mints the member discount code for
    // single-pool programs when the household's membership fee covers the program. A
    // mint failure is non-fatal: an undiscounted link is always a safe fallback,
    // per lib/shopify/discounts.ts's mintMemberDiscountCode contract. The checkout
    // signature is not optional: without it the order activates nobody.
    let discountCode: string | null = null;
    let signature: string | null = null;
    try {
      const data = await api<{ code?: string | null; signature?: string | null }>(`/api/programs/${id}/discount-code`, {
        method: 'POST',
        body: JSON.stringify({ personIds: enrolledIds }),
        invalidate: false,
      });
      // The server mints a code only for a household it finds eligible, and the code is single-use.
      discountCode = data.code ?? null;
      signature = data.signature ?? null;
    } catch (e) {
      if (e instanceof HttpError && (e.status === 400 || e.status === 403)) {
        showError(e.message);
        return false;
      }
      // Any other failure leaves no signature: refused below.
    }
    if (mockPay) {
      // Local mock: fire the Debug section's orders/paid webhook to activate the
      // PENDING enrollments, exactly as the dev Shopify tool's button does — no redirect.
      try {
        await api('/api/dev/shopify/orders-paid', {
          method: 'POST',
          body: JSON.stringify({ programId: Number(id), personIds: enrolledIds }),
          invalidate: false,
        });
        showSuccess("Payment mocked (local) — enrollment activated.");
      } catch {
        showError("Enrolled, but the mock payment failed — fire it from the Debug → Shopify tool.");
      }
      return false;
    }
    if (!signature) {
      showError("We couldn't start the checkout. Please try again.");
      return false;
    }
    setSuccessMessage("Redirecting to Shopify for secure payment...");
    // qty=N single variant + comma-joined account ids — see buildShopifyCheckoutUrl.
    window.location.href = buildShopifyCheckoutUrl(storeDomain, variantId, enrolledIds, id, signature, discountCode);
    return true; // spinner stays; page unloads on redirect
  };

  const handleEnroll = async (confirmedRepeat = false) => {
    if (!session) {
      signInToProgram();
      return;
    }
    if (selectedParticipantIds.length === 0) return;
    if (writing.current) return;
    writing.current = true;

    const isPayingOnShopify = program?.orgMemberPriceCents || program?.nonOrgMemberPriceCents;

    setEnrolling(true);

    let navigating = false; // only the Shopify redirect keeps the spinner past finally
    let wrote = false;
    try {
      // Resolve the Shopify checkout details BEFORE enrolling. A paid program with
      // no variant (or no store domain) can never be charged, so it must fail here
      // instead of creating a free, unchargeable enrollment.
      let variantId: string | null = null;
      let storeDomain: string | undefined;
      // ENV GATE (mirrors server config.shopifyMockActive ⇔ CHECKIN_ENV=local):
      //   local     → mockPay: settle the charge in-app via the Debug orders/paid
      //               webhook, no redirect (there is no local Shopify store).
      //   dev/prod  → redirect to the real store (storeDomain required).
      // Variant is always required — local synthesizes dev-mock-variant ids, so a null
      // one is a real config gap in every env.
      let mockPay = false;
      let noCheckout: string | null = null;
      if (isPayingOnShopify && program) {
        // Every app checkout follows a claim, so it sells the claimant variant when
        // the program has one; the discount code (below) does the member pricing.
        variantId = checkoutVariantId(program);
        storeDomain = shopifyStoreDomain ?? undefined;
        mockPay = isLocalInstance;
        if (!variantId || (!mockPay && !storeDomain)) {
          noCheckout = variantId
            ? "Cannot enroll: Shopify store domain not configured. Contact an admin."
            : "Cannot enroll: no pricing variant set for this program — set one in program-ops.";
          if (!memberPlaceFree) {
            showError(noCheckout);
            return; // no enrollment created — payment path is broken
          }
        }
      }

      // Re-read the roster first: a child may have been paid since this page
      // loaded, and the participants POST answers that with a 409 like any re-run.
      let alreadyActive: number[] = [];
      if (isPayingOnShopify && !confirmedRepeat) {
        // The warning is advisory: a failed re-read checks the page's roster instead.
        const fresh = await api<ProgramDetail>(`/api/programs/${id}`).catch((err: unknown) => {
          console.warn("[programs] roster re-read failed; checking repeat payments against the loaded roster", err);
          return null;
        });
        const repeats = findRepeatPayments(
          selectedParticipantIds,
          (fresh ?? program)?.participants ?? [],
          (personId) => householdMembers.find((m) => m.id === personId)?.name,
        );
        alreadyActive = repeats.map((r) => r.personId);
        // A place that costs nothing is never paid for again, even once the price has changed.
        const free = (fresh ?? program)?.viewerZeroPricePlaces ?? [];
        const paid = repeats.filter((r) => !free.includes(r.personId));
        if (paid.length > 0 && !memberPlaceFree && !leadMustPay) {
          setRepeatPayments(paid);
          // "Pay again" checks out everyone still selected.
          setSelectedParticipantIds((ids) => ids.filter((personId) => !free.includes(personId)));
          return; // the warning modal re-enters with confirmedRepeat
        }
      }

      const outcomes: EnrollOutcome[] = [];
      wrote = true;
      for (const personId of selectedParticipantIds) {
        const res = await attempt(api<{ enrollment?: { status?: string } }>(`/api/programs/${id}/participants`, {
          method: 'POST',
          body: JSON.stringify({ personId }),
          invalidate: false,
        }));
        // ok and 409 (already enrolled) are both treated as enrolled downstream.
        outcomes.push({ personId, ok: res.status === 200, status: res.status, error: res.error, active: res.data?.enrollment?.status === 'ACTIVE' || alreadyActive.includes(personId) });
      }

      const { enrolledIds, owedIds, refused } = aggregateEnrollOutcomes(outcomes);
      const named = refused.map((r) => ({ name: memberName(r.personId), reason: r.error }));

      // The server decides which places are owed; an active one never goes to checkout.
      const settled = enrolledIds.length - (isPayingOnShopify ? owedIds.length : 0);
      if (settled > 0) {
        showSuccess(settled > 1 ? `Successfully enrolled ${settled} household members!` : "Successfully enrolled!");
      }

      if (isPayingOnShopify && variantId && !noCheckout && (owedIds.length > 0 || settled === 0)) {
        const plan: CheckoutPlan = { enrolledIds: owedIds, variantId, storeDomain, mockPay };
        // A refusal pauses before checkout so the family sees who was left out; the accepted claims stay held.
        if (refused.length > 0) {
          setRefusedPause({ refusals: named, accepted: owedIds.map(memberName), plan: owedIds.length > 0 ? plan : null });
          return;
        }
        if (leadMustPay) {
          showSuccess("Your place is held. A household lead needs to pay for it.");
          return;
        }
        navigating = await goToCheckout(plan);
        return;
      }

      if (noCheckout && owedIds.length > 0) showError(noCheckout);
      named.forEach((r) => showError(`${r.name}: ${r.reason}`));
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      if (!navigating) {
        if (wrote) invalidateLoads();
        writing.current = false;
        setEnrolling(false);
      }
    }
  };

  const continueToCheckout = async () => {
    const plan = refusedPause?.plan;
    setRefusedPause(null);
    if (!plan || writing.current) return;
    writing.current = true;
    setEnrolling(true);
    let navigating = false;
    try {
      navigating = await goToCheckout(plan);
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      if (!navigating) {
        invalidateLoads();
        writing.current = false;
        setEnrolling(false);
      }
    }
  };

  return {
    session, status, program, memberPlaceFree, programLoad, successMessage, startEnrollmentProcess, signInToProgram, showEnrollmentSelection, ageUnknown, checkingAgeSetter, leadMustAddAge, addsAgeOnProfile, leadMustPay, actsForRelatives,
    picker: {
      showIntake, setShowIntake, handleIntakeSaved, loadingHousehold, householdError, householdErrorWhat, reloadHousehold, householdMembers, enrollBlock, canSelect, needsSetup, leadMustAddContact, leadMustPay, payBlocked,
      selectedParticipantIds, setSelectedParticipantIds, enrolling, handleEnroll, repeatPayments, setRepeatPayments,
      refusedPause, setRefusedPause, continueToCheckout,
      planKind, setPlanKind, confirmPlanOpened, openConfirmPlan, closeConfirmPlan, handleRequestPaymentPlan,
    },
  };
}

export type EnrollmentPickerControls = ReturnType<typeof useProgramEnrollment>["picker"];
