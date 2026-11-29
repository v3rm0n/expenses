import type { Rule, ExpenseKind } from "./types";
export const normalize = (value: string) =>
  value.normalize("NFKC").toLocaleLowerCase("et").replace(/\s+/g, " ").trim();
export function matchingRule(
  rules: Rule[],
  merchant: string,
  description: string,
  product?: string,
): Rule | undefined {
  return rules
    .filter(
      (rule) =>
        rule.enabled && (rule.field !== "product" || product !== undefined),
    )
    .sort((a, b) => a.priority - b.priority)
    .find((rule) =>
      normalize(
        rule.field === "merchant"
          ? merchant
          : rule.field === "product"
            ? product!
            : description,
      ).includes(normalize(rule.pattern)),
    );
}
export function merchantCategory(
  merchant: string,
  description = "",
  mcc?: string,
): string {
  const text = normalize(`${merchant} ${description}`);
  const patterns: [RegExp, string][] = [
    [/kindlust|insurance|\blaenukaitse\b/, "insurance"],
    [
      /netflix|spotify|apple\.com\/bill|youtube premium|adobe|icloud|openai/,
      "subscriptions",
    ],
    [
      /bolt food|wolt|restoran|restaurant|kohvik|cafe|mcdonald|hesburger|pizza/,
      "restaurants",
    ],
    [
      /bolt|uber|taxi|tallinna transport|elron|circle k|alexela|neste|o.m.v/,
      "transport",
    ],
    [/apteek|apotheka|benu|südameapteek|hambaarst|clinic|kliinik/, "health"],
    [/rimi|selver|delice|coop|lidl|prisma|maxima|grossi/, "groceries"],
    [
      /eesti energia|enefit|elektrum|elektrilevi|telia|elisa|tele2|tallinna vesi/,
      "utilities",
    ],
    [/booking\.com|airbnb|ryanair|airbaltic|finnair|hotel|hotell/, "travel"],
    [/h&m|zara|reserved|uniqlo/, "clothing"],
    [/apollo kino|cinamon|piletilevi|steam/, "entertainment"],
  ];
  const found = patterns.find(([pattern]) => pattern.test(text));
  if (found) return found[1];
  if (mcc) {
    const mappings: Record<string, string> = {
      "5411": "groceries",
      "5812": "restaurants",
      "5814": "restaurants",
      "5541": "transport",
      "4111": "transport",
      "5912": "health",
      "6300": "insurance",
      "5311": "other",
      "5734": "subscriptions",
    };
    if (mappings[mcc]) return mappings[mcc];
  }
  return "uncategorized";
}

// Keep drinks, nutrition bars, and savory foods out of the dessert category.
export function isSweetProduct(description: string): boolean {
  const text = normalize(description);
  if (
    /proteiin|protein|prot\.\s*bat|barebells|barbells|pähklibatoon|kaerabatoon|müslib|datlid|\bdates\b|karastusjook|limonaad|jäätee|iced tea|šokolaadipiim|chocolate milk|kakaojook|juustuküpsis|riisivahv|küpsetuspaber|koogi küün|pitsa|tortilla|tortilja|broileri|toorsuitsupeekon/.test(
      text,
    )
  )
    return false;
  return /[šs]okola|[šs]ok\.|shok|šok\b|šoko\b|choc|kommid|komm\b|kummikomm|vahukomm|mai[uü]spala|küpsis|küpsised|biscuit|biskviit|cookie|brownie|kook(?!os)|tort(?!il)|ekleer|croissant|churros|jäät|jaatis|jäämari|jaemari|plombiir|koorejä|mango-passioni jää|^karamelli-meresool$|vahvlipalad|geisha|kinder maxi king|mesikäpp maisipall|maisipallid iirises/.test(
    text,
  );
}

export function productCategory(description: string): string {
  const text = normalize(description);
  if (
    /\bpant\b|taara|deposit|pfand|metallist ühekorrapakend|\b(?:metall|plast|klaas)pakend\s+[a-d]\b/.test(
      text,
    )
  )
    return "deposits";
  if (
    /huggies|pampers|napp(?:y|ies)|diaper|treppenschutzgitter|windel|mähk|põnn|mahe raudne|laste hambahari|hambahari lastele|hambapasta lastele|oral-b kids|beebisalvr|babycool|water wipes|\bhipp\b|\bbaboo\b|\bn[oõ]gel\b.*(?:pud|pür)|(?:pud|pür).*\bn[oõ]gel\b/.test(
      text,
    )
  )
    return "children";
  if (/alkoholivaba|alk\.\s*vaba|non[ -]alcoholic|alcohol[ -]free/.test(text))
    return "groceries";
  if (
    /toidulisand|toidul\.\s*vitam|joogitabletid|antiseptiline|antigeeni kiirtest/.test(
      text,
    )
  )
    return "health";
  if (
    /deodorant|dušigeel|dushigeel|šampoon|shampoo|vedelseep|\bseep\b|hambahari|hambavahepuhasti|hambapasta|h\/pasta|hügieenisid|hilgieenisid|libresse|tampoon|kondoom|intiimpesugeel|losjoon/.test(
      text,
    )
  )
    return "personal_care";
  if (/töökindad|san\.\s*silikoon/.test(text)) return "home_improvement";
  if (/lillekimp/.test(text)) return "gifts";
  if (
    /õlu|olu\b|beer|vein|wine|viin|vodka|soju|sun city|siider|cider|gin\b|whisky|whiskey|tubak|sigaret/.test(
      text,
    )
  )
    return "alcohol";
  if (
    /pesuvah|pesupulb|nõudepes|puhastus|puhasti|detergent|cleaner|tualettpaber|majapidam|majapid\.pab|prügikot|ostukott|poekott|kilekott|kotitasu|biolagunev kott|paberkäter|lehträtik|küpsetuspaber|toidukile|maj\/paber|t\/paber|pesugeel|aquaphor pudel|patarei|paterei|energizer/.test(
      text,
    )
  )
    return "household";
  if (isSweetProduct(description)) return "sweets";
  // OCR sometimes drops the caron from the receipt's chocolate label.
  if (/sokolaad/.test(text)) return "groceries";
  if (
    /piim|milk|leib|sai\b|bread|juust|cheese|jogurt|yogurt|keefir|kohupiim|või\b|butter|muna|egg|kana|chicken|liha|meat|veis|pork|sealiha|kala|fish|lõhe|salmon|vorst|sink|ham\b|õun|apple|avokaado|banaan|banana|ananas|pineapple|coca[ -]?cola|limonaad|karastusjook|tomat|tomato|kartul|kart\.?\s*krõp|potato|porgand|carrot|kurk|cucumber|sibul|onion|küüslauk|garlic|lasanje|kaste|salat|salad|spinat|marj|maasik|mustik|puuvil|juurvil|pasta|makaron|riis|rice|jahu|flour|suhkur|sugar|sool|salt|kohv|coffee|tee\b|tea\b|mahl|juice|vesi|water|šokolaad|chocolate|küpsis|biscuit|pähkel|nuts|jäätis|jaatis|jääkuub|jaakuub|jäakuub|ice cream|helbed|cereal|tatra|kaera|puder|aedvi|õli|oil\b|ketšup|ketchup|toit|söök/.test(
      text,
    )
  )
    return "groceries";
  return "uncategorized";
}
export function transactionKind(
  direction: "CRDT" | "DBIT",
  description: string,
  ownTransfer: boolean,
  bankTransactionCode?: string | null,
): ExpenseKind {
  const capital = contributionKind(description);
  if (direction === "DBIT" && capital) return capital;
  if (
    direction === "CRDT" &&
    capital &&
    !/\b(?:salary|palk|töötasu|payroll|wage)\b/i.test(description) &&
    /\b(?:withdrawal|väljamakse|redemption|client money|investeerimiskonto|investment account|iii\s+(?:samba|sammas)|pensionifond|pension fund)\b/i.test(
      description,
    )
  )
    return capital;
  if (ownTransfer) return "transfer";
  const code = bankTransactionCode?.toUpperCase();
  // Card-funded wallet top-ups omit the sending account's IBAN. TOPUP also
  // labels ordinary incoming bank payments, so require the card descriptor.
  if (
    code === "EXCHANGE" ||
    (direction === "CRDT" &&
      code === "TOPUP" &&
      /\b(?:Apple Pay|Google Pay|Card)\s+Top[- ]?Up\s+by\s+\*\d{4}\s*$/i.test(
        description,
      ))
  )
    return "transfer";
  if (
    /cash withdrawal|sularaha väljav|sularahaautomaat|atm withdrawal/i.test(
      description,
    )
  )
    return "cash_movement";
  if (direction === "DBIT") return "expense";
  return /refund|tagastus|tagasimakse|return payment/i.test(description)
    ? "refund"
    : "income";
}

export function contributionKind(
  description: string,
): "investment" | "pension" | null {
  const text = normalize(description);
  if (/\btuleva\b/.test(text)) return "investment";
  if (
    /\bpensionikeskus\b|\bpensionifond\b|\bpension fund\b|\bpension contribution\b|\bpensionimakse\b|\biii\s+(?:samba|sammas)\b/.test(
      text,
    )
  )
    return "pension";
  if (
    /\blightyear\b|\binteractive brokers\b|\binvesteerimiskonto\b|\binvestment account\b|\binvestment contribution\b/.test(
      text,
    )
  )
    return "investment";
  return null;
}
export function contributionCategory(kind: string): string | null {
  return kind === "investment"
    ? "investments"
    : kind === "pension"
      ? "pension"
      : null;
}
export function allocationAmount(kind: string, amount: number): number {
  return ["expense", "refund", "investment", "pension"].includes(kind)
    ? -amount
    : 0;
}
