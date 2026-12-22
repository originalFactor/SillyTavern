// Source NovelAI model-specific defaults (src/endpoints/novelai.js).
const clioBans = [[3], [49356], [1431], [31715], [34387], [20765], [30702], [10691], [49333], [1266], [19438], [43145], [26523], [41471], [2936], [85, 85], [49332], [7286], [1115], [24]];
const eratoBans = [[16067], [933, 11144], [25106, 11144], [58, 106901, 16073, 33710, 25, 109933], [933, 58, 11144], [128030], [58, 30591, 33503, 17663, 100204, 25, 11144]];
const hypeBans = [58, 60, 90, 92, 685, 1391, 1782, 2361, 3693, 4083, 4357, 4895, 5512, 5974, 7131, 8183, 8351, 8762, 8964, 8973, 9063, 11208, 11709, 11919, 12878, 12962, 13018, 13412, 14631, 14692, 14980, 15090, 15437, 16151, 16410, 16589, 17241, 17414, 17635, 17816, 17912, 18083, 18161, 18477, 19629, 19779, 19953, 20520, 20598, 20662, 20740, 21476, 21737, 22133, 22241, 22345, 22935, 23330, 23785, 23834, 25295, 25597, 25719, 25787, 25915, 26076, 26358, 26398, 26894, 26933, 27007, 27422, 28013, 29164, 29225, 29342, 29565, 29795, 30072, 30109, 30138, 30866, 31161, 31478, 32092, 32239, 32509, 33116, 33250, 33761, 34171, 34758, 34949, 35944, 36338, 36463, 36786, 36796, 36937, 37250, 37913, 37981, 38165, 38362, 38381, 38430, 38892, 39850, 39893, 41832, 41888, 42535, 42669, 42785, 42924, 43839, 44438, 44587, 44926, 45144, 45297, 46110, 46570, 46581, 46956, 47175, 47182, 47527, 47715, 48600, 48683, 48688, 48874, 48999, 49074, 49082, 49146, 49946, 10221, 4841, 1427, 29343, 37405, 35780, 2602, 50256].map(id => [id]).concat([[2602, 834]]);
hypeBans.push([11907]);
const clioWhitelist = [49256, 49264, 49231, 49230, 49287, 85, 49255, 49399, 49262, 336, 333, 432, 363, 468, 492, 745, 401, 426, 623, 794, 1096, 2919, 2072, 7379, 1259, 2110, 620, 526, 487, 16562, 603, 805, 761, 2681, 942, 8917, 653, 3513, 506, 5301, 562, 5010, 614, 10942, 539, 2976, 462, 5189, 567, 2032, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 588, 803, 1040, 49209, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const eratoWhitelist = [6, 1, 11, 13, 25, 198, 12, 9, 8, 279, 264, 459, 323, 477, 539, 912, 374, 574, 1051, 1550, 1587, 4536, 5828, 15058, 3287, 3250, 1461, 1077, 813, 11074, 872, 1202, 1436, 7846, 1288, 13434, 1053, 8434, 617, 9167, 1047, 19117, 706, 12775, 649, 4250, 527, 7784, 690, 2834, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 1210, 1359, 608, 220, 596, 956, 3077, 44886, 4265, 3358, 2351, 2846, 311, 389, 315, 304, 520, 505, 430];
export function novelWireBody(body: Record<string, unknown>): Record<string, unknown> {
    const model = String(body.model);
    const clio = /clio|kayra/.test(model);
    const erato = model.includes('erato');
    const parameters: Record<string, unknown> = {};
    for (const field of ['use_string', 'temperature', 'max_length', 'min_length', 'tail_free_sampling', 'repetition_penalty', 'repetition_penalty_range', 'repetition_penalty_slope', 'repetition_penalty_frequency', 'repetition_penalty_presence', 'top_a', 'top_p', 'top_k', 'typical_p', 'mirostat_lr', 'mirostat_tau', 'phrase_rep_pen', 'stop_sequences', 'generate_until_sentence', 'use_cache', 'return_full_text', 'prefix', 'order', 'num_logprobs', 'min_p', 'math1_temp', 'math1_quad', 'math1_quad_entropy_scale']) if (body[field] !== undefined) parameters[field] = body[field];
    parameters.use_string ??= true;
    parameters.repetition_penalty_whitelist = clio ? clioWhitelist : erato ? eratoWhitelist : null;
    const bans = clio ? clioBans : erato ? eratoBans : model.includes('hypebot') ? hypeBans : [];
    const badWords = [...bans, ...(Array.isArray(body.bad_words_ids) ? body.bad_words_ids.filter((ids: unknown): ids is number[] => Array.isArray(ids) && ids.length > 0 && ids.every(Number.isInteger)) : [])];
    parameters.bad_words_ids = badWords.length ? badWords : null;
    parameters.logit_bias_exp = [...(clio || erato ? (clio ? [23, 21] : [12488, 128041]).map(id => ({ sequence: [id], bias: -0.08, ensure_sequence_finish: false, generate_once: false })) : []), ...(Array.isArray(body.logit_bias_exp) ? body.logit_bias_exp : [])];
    if (body.prefix === 'theme_textadventure' && (clio || erato)) parameters.eos_token_id = erato ? 29 : 49405;
    return { input: body.input, model, parameters };
}
