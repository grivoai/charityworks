"use client";

import HCaptcha from "@hcaptcha/react-hcaptcha";
import { Suspense, useEffect, useRef, useState } from "react";
import { hcaptchaSiteKey } from "@/lib/site-config";
import { at, editable } from "@/lib/editable";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { BookingPanel } from "@/components/BookingPanel";
import type { ContactPage, SiteContent } from "@/content/types";
// Type-only, so the server-side registry module is never pulled into this
// client bundle — only the plain lookup object the page passes as a prop.
import type { InterestLookup } from "@/lib/interests";
import type { LeadSource } from "@/lib/lead-context";

type Status = "idle" | "submitting" | "success" | "error";

/**
 * Contact form rendered from the field definitions in the content layer.
 *
 * Fields are data, not markup, so Phase 2's form builder can drive this same
 * renderer. Submissions POST to /api/contact rather than being swallowed
 * client-side, giving that work a real endpoint to grow into.
 *
 * This is the only form on the site. A request for a specific lot, a request
 * for an auctioneer and the auction planner quiz all land here with context in
 * the query string rather than on a form of their own, so every enquiry reaches
 * the same endpoint and the same downstream automation.
 *
 * On success the fields are replaced by the thank-you message and Calendly's
 * scheduling widget, so someone who is ready now can book instead of waiting on
 * the follow-up. That is offered in addition to the lead, never instead of it:
 * the submission has already been delivered and logged before it renders.
 */
export function ContactForm({
  form,
  booking,
  phone,
  idPrefix = "",
  source = "contact-page",
  interests,
  path,
}: {
  form: ContactPage["form"];
  /**
   * Passed in rather than imported. This is a client component and the content
   * layer is server-only, so the booking settings are read by the server
   * component that renders this and handed down. An empty `url` switches the
   * widget off and the success state falls back to the message alone.
   */
  booking: SiteContent["booking"];
  /** Site details' number, given in the message shown to someone rate limited. */
  phone: SiteContent["contact"]["phone"];
  /**
   * Namespaces the generated field ids. The form renders on both / and
   * /contact, and duplicate ids would break every label's `for` association if
   * the two ever appear on the same document.
   */
  idPrefix?: string;
  /** Fallback source, used when the URL names no specific interest. */
  source?: LeadSource;
  /**
   * Id -> label map for resolving `?interest=`. Omitted on surfaces that cannot
   * carry an interest (the home page form), which keeps it out of that bundle.
   */
  interests?: InterestLookup;
  /**
   * Where this form's wording sits, e.g. `"form"` on the contact page and
   * `"contact:form"` on the home page — which renders the same record without
   * owning it, so a click there has to offer the contact editor rather than
   * look for a field the home document does not have.
   */
  path?: string;
}) {
  const [status, setStatus] = useState<Status>("idle");
  /** What came back from a successful submission, used to set up the booking. */
  const [lead, setLead] = useState<SubmittedLead | null>(null);
  const successRef = useRef<HTMLDivElement>(null);
  const fieldId = (id: string) => (idPrefix ? `${idPrefix}-${id}` : id);

  /**
   * The CAPTCHA appears only when the server asks for it.
   *
   * This form sits on the site's main conversion path, so a first-time
   * enquirer sees nothing: the endpoint tracks volume per address and only
   * returns `captchaRequired` once someone has already sent several. The
   * widget then renders, the visitor solves it, and their filled-in form is
   * still there to send — which is why the error state keeps the fields rather
   * than resetting.
   */
  const [captchaNeeded, setCaptchaNeeded] = useState(false);
  const [captchaToken, setCaptchaToken] = useState("");
  const [blocked, setBlocked] = useState(false);
  const captcha = useRef<HCaptcha>(null);

  /**
   * When this form became fillable. Sent with the payload so the endpoint can
   * refuse a submission that arrived faster than a person could type one.
   * A ref, not state: it must not change on re-render.
   */
  const renderedAt = useRef(Date.now());

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formEl = event.currentTarget;
    setStatus("submitting");

    try {
      // Hidden context inputs are part of the form, so FormData collects them
      // alongside the visible fields with no special handling here.
      const payload = collect(new FormData(formEl));
      const response = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        /* The anti-abuse values ride alongside the answers rather than inside
           `payload`, which is read below for the booking prefill and should
           stay exactly what the visitor typed. */
        body: JSON.stringify({
          ...payload,
          renderedAt: renderedAt.current,
          /* The page the form was sent from (home, /contact, a custom
             page). The server prefers `sourcePath` — the page that linked
             here via `?from=` — when there is one. */
          formPage: window.location.pathname,
          ...(captchaToken ? { captchaToken } : {}),
        }),
      });

      if (response.status === 429) {
        setBlocked(true);
        setStatus("error");
        return;
      }

      if (response.status === 403) {
        /* The endpoint wants a CAPTCHA. Show it and let them send again — the
           form still holds what they typed. A spent token is cleared, since
           hCaptcha tokens are single use and resubmitting one fails on the
           CAPTCHA rather than on anything the visitor did. */
        const body = await response.json().catch(() => null);
        if (body?.captchaRequired) {
          setCaptchaNeeded(true);
          setCaptchaToken("");
          captcha.current?.resetCaptcha();
          setStatus("error");
          return;
        }
      }

      if (!response.ok) throw new Error(`Request failed: ${response.status}`);

      // Read from the payload rather than the form: reset() is about to clear
      // it, and these values are what prefill the booking widget.
      const body = await response.json().catch(() => null);
      setLead({
        leadId: typeof body?.leadId === "string" ? body.leadId : "",
        name: asText(payload.name),
        email: asText(payload.email),
        source: asText(payload.source) || source,
      });

      formEl.reset();
      setStatus("success");
    } catch {
      setStatus("error");
    }
  }

  // The fields are gone by the time this runs, so focus would otherwise be
  // sitting on a detached node and fall back to the top of the document.
  // Moving it to the confirmation keeps a keyboard or screen reader user where
  // the content went — directly above the booking widget.
  useEffect(() => {
    if (status === "success") successRef.current?.focus();
  }, [status]);

  // className is a constant string, and must stay one. This element carries
  // `.reveal`, whose `in` class RevealObserver adds imperatively; interpolating
  // status here would have React rewrite the whole attribute on submit and
  // wipe it, fading the panel out at the moment of success. Only the children
  // below change. Same reason FaqAccordion styles its open state from an
  // attribute — see RevealObserver.
  return (
    <form className="contact-form reveal d1" onSubmit={handleSubmit}>
      {status === "success" && lead ? (
        <div
          className="form-success"
          role="status"
          ref={successRef}
          tabIndex={-1}
        >
          <p className="form-success-msg" {...editable(at(path, "successMessage"))}>
            {form.successMessage}
          </p>

          {/* No `.reveal` anywhere in here. RevealObserver takes its snapshot
              of `.reveal:not(.in)` once per navigation, so an element mounted
              this late is never observed and would sit at opacity 0 forever. */}
          {booking.url && (
            <BookingPanel
              booking={booking}
              name={lead.name}
              email={lead.email}
              leadId={lead.leadId}
              campaign={lead.source}
            />
          )}
        </div>
      ) : (
      <div className="form-grid">
        {/* useSearchParams() suspends during prerender; isolating it here keeps
            the rest of the form statically rendered rather than forcing the
            whole page to be dynamic just to read one query parameter. */}
        <Suspense fallback={null}>
          <LeadContextFields source={source} interests={interests} />
        </Suspense>

        {form.fields.map((field, index) => {
          /* A group of boxes rather than one input, so it is a fieldset with a
             legend rather than a label pointing at a single id — there is no
             one control for a label to be `for`. Rendered before the ordinary
             branch below because almost none of that markup applies. */
          if (field.type === "checkboxes") {
            const options = field.options ?? [];
            // Nothing to tick. Rendering an empty bordered box with a heading
            // and no controls would look like something failed to load.
            if (options.length === 0) return null;
            return (
              <fieldset
                key={field.id}
                className={`field field-checks${
                  field.width === "full" ? " full" : ""
                }`}
              >
                <legend {...editable(at(path, "fields", index, "label"))}>
                  {field.label}
                  {field.required && <span className="sr-only"> (required)</span>}
                </legend>
                <div className="check-row">
                  {options.map((option, optionIndex) => (
                    <label
                      key={option}
                      className="check"
                      htmlFor={fieldId(`${field.id}-${optionIndex}`)}
                    >
                      <input
                        id={fieldId(`${field.id}-${optionIndex}`)}
                        type="checkbox"
                        name={field.name}
                        value={option}
                      />
                      <span
                        {...editable(
                          at(path, "fields", index, "options", optionIndex)
                        )}
                      >
                        {option}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          }

          return (
          <div
            key={field.id}
            className={`field${field.width === "full" ? " full" : ""}`}
          >
            <label
              htmlFor={fieldId(field.id)}
              {...editable(at(path, "fields", index, "label"))}
            >
              {field.label}
              {field.required && <span className="sr-only"> (required)</span>}
            </label>
            {field.type === "textarea" ? (
              <textarea
                id={fieldId(field.id)}
                name={field.name}
                placeholder={field.placeholder}
                {...editable(at(path, "fields", index, "placeholder"))}
                required={field.required}
              />
            ) : (
              <input
                id={fieldId(field.id)}
                name={field.name}
                type={field.type}
                placeholder={field.placeholder}
                {...editable(at(path, "fields", index, "placeholder"))}
                required={field.required}
              />
            )}
          </div>
          );
        })}

        {/* Above the button rather than under the heading: someone reads a
            form top to bottom and hesitates at the end of it, with the cursor
            over the thing they are not sure they want to press. */}
        {form.note && (
          <p className="form-note" {...editable(at(path, "note"))}>
            {form.note}
          </p>
        )}

        {/* The honeypot.
            Hidden from sight and from assistive technology, and taken out of
            the tab order, so nobody filling the form in can reach it — while an
            automated client that fills every input it finds will. `aria-hidden`
            plus `tabIndex={-1}` matter as much as the CSS: a screen reader user
            who landed in this field and typed would have their enquiry silently
            discarded, which is the one way a honeypot can do real harm.
            Not `type="hidden"` — bots skip those. */}
        <div className="form-hp" aria-hidden="true">
          <label htmlFor={fieldId("website")}>Website</label>
          <input
            id={fieldId("website")}
            name="website"
            type="text"
            tabIndex={-1}
            autoComplete="off"
          />
        </div>

        {captchaNeeded && (
          <div className="form-captcha">
            <p className="form-captcha-note">
              One quick check before we send this — we have had a few
              submissions from this connection.
            </p>
            <HCaptcha
              ref={captcha}
              sitekey={hcaptchaSiteKey}
              onVerify={setCaptchaToken}
              onExpire={() => setCaptchaToken("")}
            />
          </div>
        )}

        <button
          type="submit"
          className="btn btn-gold form-submit"
          disabled={status === "submitting"}
        >
          {status === "submitting" ? (
            "Sending…"
          ) : (
            <span {...editable(at(path, "submitLabel"))}>{form.submitLabel}</span>
          )}
        </button>

        <div className="form-msg" role="status" aria-live="polite">
          {status === "error" ? (
            blocked ? (
              /* Not the editable error message: that one says the send failed,
                 and this is a refusal with a way around it. Deliberately gives
                 the phone number, because someone who has genuinely hit the
                 limit still needs to reach the client. */
              <span>
                We have had several enquiries from this connection recently.
                Please try again shortly, or call us on {phone}.
              </span>
            ) : captchaNeeded && !captchaToken ? (
              <span>Complete the check above, then send again.</span>
            ) : (
              <span {...editable(at(path, "errorMessage"))}>
                {form.errorMessage}
              </span>
            )
          ) : (
            ""
          )}
        </div>
      </div>
      )}
    </form>
  );
}

/**
 * Planner answers the form will forward if they are in the URL.
 *
 * Mirrors the `quiz*` keys `/api/contact` accepts. Listed explicitly rather
 * than copied from the query string wholesale, so a crafted link cannot add
 * fields of its own to the submission.
 */
const QUIZ_PARAMS = [
  "quizEventType",
  "quizAttendance",
  "quizFormat",
  "quizPriceBand",
  "quizInterests",
  "quizRecommended",
] as const;

/**
 * Which source each kind of interest implies. Exhaustive over the record types
 * by construction, so adding one to the registry is a type error here rather
 * than a lead quietly filed under the wrong source.
 */
const SOURCE_FOR_TYPE: Record<InterestRecordType, LeadSource> = {
  item: "item-request",
  category: "category-request",
  auctioneer: "auctioneer-request",
  partner: "partner-request",
};

type InterestRecordType = NonNullable<InterestLookup[string]>["type"];

/** The parts of a delivered submission the booking widget needs. */
type SubmittedLead = {
  leadId: string;
  name: string;
  email: string;
  source: string;
};

/** FormData entries are string | File; only the string case is meaningful here. */
function asText(value: FormDataEntryValue | undefined): string {
  return typeof value === "string" ? value : "";
}

/**
 * FormData -> the flat object the endpoint parses.
 *
 * `Object.fromEntries` was enough while every input had a distinct name. A
 * `checkboxes` question puts several inputs under ONE name, and fromEntries
 * keeps only the last of them — three boxes ticked would have arrived as one
 * answer, silently, with no error anywhere. Repeated names are joined instead,
 * which is also the shape the answer is read in downstream: one string per
 * question.
 */
function collect(data: FormData): Record<string, string> {
  const payload: Record<string, string> = {};
  for (const [key, value] of data.entries()) {
    const text = asText(value);
    payload[key] = key in payload ? `${payload[key]}, ${text}` : text;
  }
  return payload;
}

/**
 * The hidden context travelling with the submission, plus a visible note
 * confirming what the enquiry is about.
 *
 * Only an *identifier* is submitted. The label shown here is resolved from the
 * lookup the server supplied, and an id that resolves to nothing renders no
 * note at all — so a hand-edited `?interest=` cannot put arbitrary text on the
 * page or into the lead. The server repeats the same resolution rather than
 * trusting anything sent from here.
 */
function LeadContextFields({
  source,
  interests,
}: {
  source: LeadSource;
  interests?: InterestLookup;
}) {
  const params = useSearchParams();

  const interestId = params.get("interest") ?? "";
  const record = interests && interestId ? interests[interestId] : undefined;

  // Root-relative only. The server re-checks; this keeps a junk value from
  // being submitted in the first place.
  const rawFrom = params.get("from") ?? "";
  const sourcePath =
    rawFrom.startsWith("/") && !rawFrom.startsWith("//") ? rawFrom : "";

  // Derived from what the id actually resolved to, so the recorded source can
  // never contradict the recorded interest.
  const resolvedSource: LeadSource = record
    ? SOURCE_FOR_TYPE[record.type]
    : source;

  // Planner answers, when the lead came from the quiz. Carried as hidden fields
  // and never rendered as text: these are raw query-string values, and printing
  // one would be a way to put chosen wording on the page. The server sanitises
  // them again and caps their length.
  const fromQuiz = params.get("source") === "quiz";
  const quiz = fromQuiz
    ? QUIZ_PARAMS.map((key) => [key, params.get(key) ?? ""] as const).filter(
        ([, value]) => value !== ""
      )
    : [];

  return (
    <>
      <input
        type="hidden"
        name="source"
        value={fromQuiz && !record ? "quiz" : resolvedSource}
      />
      {sourcePath && (
        <input type="hidden" name="sourcePath" value={sourcePath} />
      )}
      {record && <input type="hidden" name="interestId" value={interestId} />}

      {quiz.map(([key, value]) => (
        <input key={key} type="hidden" name={key} value={value} />
      ))}

      {/* Static text, deliberately. The banner confirms the answers travelled
          without echoing any of them back. */}
      {fromQuiz && !record && (
        <div className="lead-context">
          <p>
            <span className="lead-context-label">Coming from</span>
            <strong>Your auction planner answers</strong>
            <span className="lead-context-parent">
              They&rsquo;re attached to this enquiry — no need to retype them.
            </span>
          </p>
          <Link href="/contact" className="lead-context-clear">
            Clear
          </Link>
        </div>
      )}

      {record && (
        <div className="lead-context">
          <p>
            <span className="lead-context-label">You&rsquo;re asking about</span>
            <strong>{record.label}</strong>
            {record.categoryLabel && (
              <span className="lead-context-parent">{record.categoryLabel}</span>
            )}
          </p>
          {/* Scrubs the query string, so someone who followed the wrong link can
              send a general enquiry without hunting for the plain form. */}
          <Link href="/contact" className="lead-context-clear">
            Clear
          </Link>
        </div>
      )}
    </>
  );
}
