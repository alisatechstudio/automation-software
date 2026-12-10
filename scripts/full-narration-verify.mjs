// Verify that buildEditorialFallback narrates the ENTIRE cleaned description:
// no character caps, no filler context notes, repeated-headline prefix stripped.
// Run AFTER `pnpm build` (imports from dist/), mirroring scripts/mp3-duration-verify.mjs.
import { cleanHeadlineForDisplay } from '../dist/services/tts/cleaner.js';
import { ScriptRewriterService } from '../dist/services/llm/script-rewriter.js';

const svc = Object.create(ScriptRewriterService.prototype);
const fallback = (input) => svc.buildEditorialFallback(input);

let allOk = true;
function check(label, ok, detail) {
  allOk = allOk && ok;
  console.log(`${label}: ${ok ? 'OK' : 'FAIL'}${ok ? '' : ` — ${detail}`}`);
}

// 1. Long English body: nothing caps it; final sentence survives.
const enHeadline = 'City Council Approves Ten Year Transit Expansion Plan';
const enBody = [
  'The city council voted unanimously last night to approve a ten year transit expansion plan that will add four new bus routes across the northern districts.',
  'Officials say the project will cost roughly two hundred million dollars over the next decade and create about one thousand construction jobs.',
  'The plan also includes upgraded signaling at twelve major intersections and a dedicated cycling corridor along the riverfront.',
  'Funding will come from a mix of municipal bonds and a newly announced federal infrastructure grant of forty five million dollars.',
  'Community leaders welcomed the decision but asked for more pedestrian safety audits before construction begins next spring.',
  'The first phase of the project is expected to break ground in early next year with public service starting within eighteen months.',
].join(' ');
const enLast = enBody.slice(enBody.lastIndexOf('. ') + 2); // final sentence incl. its own trailing '.'
const long = fallback({ headline: enHeadline, description: enBody, isEnglish: true });
check(
  'long EN (>760, ends with last sentence, no LLM)',
  long.rewrittenByLlm === false && long.spokenScript.length > 760 && long.spokenScript.endsWith(enLast),
  `len=${long.spokenScript.length}, ends="${long.spokenScript.slice(-60)}"`
);

// 2. Dedup: Bengali description that repeats the headline must not read it twice.
const bnHeadline = 'নতুন বিমা নীতিমা আনুষ্ঠানিকভাবে কার্যকর হয়েছে';
const bnBody = [
  'সরকার গতকাল নতুন বিমা নীতিমা কার্যকর করেছে যা দেশের সাধারণ মানুষের জন্য আধুনিক সেবা নিশ্চিতে তৈরি করা হয়েছে।',
  'এই নীতিমা অনুসারে বিমা সংস্থাগুলো প্রতিবছর স্বচ্ছ হিসাব দেওয়ার বাধ্যবাধকতা পাবে এবং ক্ষতিপূরণের সময় আগের তিন মাস থেকে কমিয়ে দুই সপ্তাহে নামানো হয়েছে।',
  'রural জনগোষ্ঠীর জন্য আলাদা হালকা বিমা পলিসি চালু করার পরিকল্পনাও নীতিমাতে রাখা হয়েছে, যা ছয় কোটির বেশি পরিবারকে কভারেজ দিতে পারে।',
  'বিভাগ সূত্রে জানা যায় নতুন প্যানেলের সদস্যরা আগামী এক মাসের মধ্যে চূড়ান্ত বিধান জারি করবেন।',
].join(' ');
const bnLast = bnBody.slice(bnBody.lastIndexOf('। ') + 2); // final sentence incl. its own trailing '।'
const dedup = fallback({
  headline: bnHeadline,
  description: `${bnHeadline}। ${bnBody}`,
  isEnglish: false,
});
check(
  'dedup BN (no repeated headline, ends with last sentence)',
  !dedup.spokenScript.toLowerCase().startsWith(bnHeadline.toLowerCase()) && dedup.spokenScript.endsWith(bnLast),
  `head="${dedup.spokenScript.slice(0, 40)}" tail="${dedup.spokenScript.slice(-40)}"`
);

// 3. Thin: no description at all → narration is exactly the clean headline, no filler.
const thinHeadline = 'Storm Warning Issued for the Coastal Districts';
const thin = fallback({ headline: thinHeadline, description: undefined, isEnglish: true });
check(
  'thin (no description = clean headline, no filler)',
  thin.spokenScript === cleanHeadlineForDisplay(thinHeadline),
  `got="${thin.spokenScript}"`
);

// 4. Bengali long body: full read, final sentence survives.
const bnLong = fallback({ headline: bnHeadline, description: bnBody, isEnglish: false });
check(
  'long BN (ends with last sentence)',
  bnLong.spokenScript.endsWith(bnLast),
  `len=${bnLong.spokenScript.length}, tail="${bnLong.spokenScript.slice(-40)}"`
);

console.log(allOk ? '\nALL OK' : '\nFAILURES PRESENT');
process.exit(allOk ? 0 : 1);
