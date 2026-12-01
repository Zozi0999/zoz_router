'use strict';

const assert = require('assert');
const ts = require('./text-safety.js');

const TURN_1_PROMPT = `1. Why do you want to preprocess and review data before using it to train a machine learning model?
To filter out harmful content and verify that the data is unbiased.
To verify that the texts in the data are written in the correct language.
To remove irrelevant content like HTML tags or emojis and to fix typos.
To make sure you have sufficient memory for processing the data.
2. Assume you are training a small language model on the following 10 sentences that vary in length.
"I love NLP" (3 words)
"Natural language processing is fun" (5 words)
"Transformers are great" (3 words)
"We learn about n-grams and padding" (6 words)
"Probability plays a key role" (5 words)
"Batching helps with computational efficiency" (5 words)
"Padding sequences ensure uniform lengths" (5 words)
"Knowing your dataset is important" (5 words)
"Stochasticity introduces randomness" (3 words)
"Language models generate predictions" (4 words)
If you pad all sequences such that they are all as long as the longest sequence, how many pad tokens do you have to insert in total across all sequences?
6 1
16
0`;

// 1. Exact Turn 1 multi-question quiz: Q1 = latent_multi_bernoulli, Q2 = strict_single
const qs1 = ts.extractStructuredQuizQuestions(TURN_1_PROMPT);
assert.strictEqual(qs1.length, 2, 'Should extract 2 structured questions from Turn 1');
assert.strictEqual(qs1[0].cardinalityMode, 'latent_multi_bernoulli', 'Q1 must be latent_multi_bernoulli');
assert(qs1[0].latentMultiProb >= 0.85, `Expected Q1 latentMultiProb >= 0.85, got ${qs1[0].latentMultiProb}`);
assert.strictEqual(qs1[1].cardinalityMode, 'strict_single', 'Q2 must be strict_single');
assert.strictEqual(qs1[1].latentMultiProb, 0, 'Q2 scalar options must yield latentMultiProb === 0');

const cal1 = ts.computeBayesianDecisionCalibration(TURN_1_PROMPT, {});
assert.strictEqual(cal1.isMultiQuestion, true, 'Turn 1 isMultiQuestion must be true');
assert.strictEqual(cal1.hasLatentMultiQuestion, true, 'Turn 1 hasLatentMultiQuestion must be true');
assert(cal1.calibrationDirective.includes('[Bernoulli Independen'), 'Directive must tag Soal 1 with [Bernoulli Independen');
assert(cal1.calibrationDirective.includes('[Eksklusif Tunggal'), 'Directive must tag Soal 2 with [Eksklusif Tunggal');

// 2. Exact Turn 2: "nomor 1 pilihan ganda"
const cue2 = ts.detectCardinalityRevisionCue('nomor 1 pilihan ganda');
assert(cue2, 'Turn 2 must match detectCardinalityRevisionCue');
assert.strictEqual(cue2.targetQuestionNumber, 1);
assert.strictEqual(cue2.mode, 'multi');
assert.strictEqual(cue2.minK, 2);
assert.strictEqual(ts.isRevisionQuery('nomor 1 pilihan ganda'), true, 'Turn 2 must be classified as revision');
assert.strictEqual(ts.isPostHocProjectionQuery('nomor 1 pilihan ganda'), null, 'Turn 2 must not be hijacked as post-hoc');

const hist1 = [
  { role: 'user', content: TURN_1_PROMPT },
  { role: 'assistant', content: '1. C\n(To remove irrelevant content like HTML tags or emojis and to fix typos)\n2. 16' }
];
const cal2 = ts.computeBayesianDecisionCalibration('nomor 1 pilihan ganda', { session: { messages: hist1 } });
assert.strictEqual(cal2.isQuizRevision, true, 'Turn 2 isQuizRevision must be true');
assert.strictEqual(cal2.isMultiSelectQuestion, true, 'Turn 2 isMultiSelectQuestion must be true');
assert.strictEqual(cal2.targetQuestionNumber, 1, 'Turn 2 targetQuestionNumber must be 1');
assert(cal2.parentQuestionText.includes('Why do you want to preprocess'), 'Turn 2 parentQuestionText must recover Q1');
assert(cal2.parentQuestionText.includes('pad tokens'), 'Turn 2 parentQuestionText must recover Q2');
assert(cal2.reconstructedUserPrompt.includes('A. To filter out harmful content'), 'Turn 2 must include Soal 1 options A..D');
assert(cal2.reconstructedUserPrompt.includes('||v||_1 >= 2'), 'Turn 2 must specify ||v||_1 >= 2 cardinality constraint');
assert(cal2.reconstructedUserPrompt.includes('PERTAHANKAN opsi benar'), 'Turn 2 must preserve valid prior options');

// 3. Exact Turn 3: "harus lebih dari satu" after Turn 2
const hist2 = [
  ...hist1,
  { role: 'user', content: 'nomor 1 pilihan ganda' },
  { role: 'assistant', content: '1. C\nTo remove irrelevant content like HTML tags or emojis and to fix typos.' }
];
const cal3 = ts.computeBayesianDecisionCalibration('harus lebih dari satu', { session: { messages: hist2 } });
assert.strictEqual(cal3.isQuizRevision, true, 'Turn 3 isQuizRevision must be true');
assert.strictEqual(cal3.isMultiSelectQuestion, true, 'Turn 3 isMultiSelectQuestion must be true');
assert.strictEqual(cal3.targetQuestionNumber, 1, 'Turn 3 must inherit carriedTargetQuestionNumber === 1');
assert(cal3.parentQuestionText.includes('Why do you want to preprocess'), 'Turn 3 must skip Turn 2 and recover Turn 1 quiz');
assert(cal3.reconstructedUserPrompt.includes('A. To filter out harmful content'), 'Turn 3 must focus Soal 1 options A..D');
assert(cal3.reconstructedUserPrompt.includes('||v||_1 >= 2'), 'Turn 3 must include ||v||_1 >= 2');

// 4. Standalone Q1 -> latent_multi_bernoulli
const standaloneQ1 = `Why do you want to preprocess and review data before using it to train a machine learning model?
To filter out harmful content and verify that the data is unbiased.
To verify that the texts in the data are written in the correct language.
To remove irrelevant content like HTML tags or emojis and to fix typos.
To make sure you have sufficient memory for processing the data.`;
const standProf = ts.computeOptionCardinalityProfile(standaloneQ1, [
  'To filter out harmful content and verify that the data is unbiased.',
  'To verify that the texts in the data are written in the correct language.',
  'To remove irrelevant content like HTML tags or emojis and to fix typos.',
  'To make sure you have sufficient memory for processing the data.'
]);
assert.strictEqual(standProf.mode, 'latent_multi_bernoulli');
assert(standProf.latentMultiProb >= 0.85, `Expected standalone Q1 latentMultiProb >= 0.85, got ${standProf.latentMultiProb}`);
const calStand = ts.computeBayesianDecisionCalibration(standaloneQ1, {});
assert.strictEqual(calStand.hasLatentMultiQuestion, true);
assert(calStand.calibrationDirective.includes('S* = {i : v_i = 1'), 'Standalone Q1 directive must enable Bernoulli selection');

// 5. YobeReads case study -> latent_multi_bernoulli
const yobeStem = 'Throughout this course you have considered the importance of value alignment when identifying solutions to address in your community. Read the case study below and identify the moral values represented. Which of the following moral values are represented in the YobeReads initiative?';
const yobeOpts = [
  'It ensures equal access to education for underserved remote communities regardless of background.',
  'It promotes collaborative peer learning and interconnected community bonds.',
  'It embeds local fables and shared heritage through dialogue with community elders.',
  'It maximizes short-term commercial software licensing fees for private schools.'
];
const yobeProf = ts.computeOptionCardinalityProfile(yobeStem, yobeOpts);
assert.strictEqual(yobeProf.mode, 'latent_multi_bernoulli', `YobeReads expected latent_multi_bernoulli, got ${yobeProf.mode} (p=${yobeProf.latentMultiProb})`);

// 6. AI Interface singular classifier -> strict_single
const ifaceStem = 'Which common AI interface is depicted when an online tool simplifies technical jargon into plain paragraphs?';
const ifaceOpts = [
  'Text-based AI interfaces',
  'Chatbots',
  'Voice assistants',
  'Recommendation systems'
];
const ifaceProf = ts.computeOptionCardinalityProfile(ifaceStem, ifaceOpts);
assert.strictEqual(ifaceProf.mode, 'strict_single', `AI interface expected strict_single, got ${ifaceProf.mode}`);

// 7. Superlative "the BEST" -> strict_single
const bestProf = ts.computeOptionCardinalityProfile(
  'Which of the following is the BEST strategy for protecting model weights before deployment?',
  [
    'To remove noisy HTML tags from HTML scrape logs before ingestion.',
    'To apply differential privacy noise calibration during stochastic gradient updates.',
    'To verify language tags match ISO codes across all training documents.',
    'To check server RAM availability before batch tokenization.'
  ]
);
assert.strictEqual(bestProf.mode, 'strict_single', 'Superlative "the BEST" must stay strict_single');

// 8. "All of the above" -> strict_single
const compositeProf = ts.computeOptionCardinalityProfile(
  'Why do you want to preprocess and review data?',
  [
    'To filter out harmful content and verify unbiased data.',
    'To verify correct language.',
    'To remove irrelevant tags and fix typos.',
    'All of the above'
  ]
);
assert.strictEqual(compositeProf.mode, 'strict_single', '"All of the above" must stay strict_single');

// 9. Full pasted quiz with "pilihan ganda" -> isRevisionQuery must be false
const fullPastedQuiz = `Soal pilihan ganda: Manakah teknologi AI berikut yang digunakan untuk pemrosesan teks?
A. Natural Language Processing
B. Relational Database Normalization
C. Hardware BIOS Firmware
D. Static CSS Layout`;
assert.strictEqual(ts.isRevisionQuery(fullPastedQuiz), false, 'Full pasted quiz with "pilihan ganda" must NOT be flagged as revision');
assert.strictEqual(ts.detectCardinalityRevisionCue(fullPastedQuiz), null);

console.log('ALL_V878_PURE_MATH_CARDINALITY_TESTS_PASSED');
