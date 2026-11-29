import { describe, expect, it } from "vitest";
import {
  productCategory,
  isSweetProduct,
  merchantCategory,
} from "../../src/lib/classification";
import { parseAmazonReceipt } from "../../src/lib/amazon-receipt";
import {
  parseWoltReceipt,
  recategorizeWoltDiscounts,
} from "../../src/lib/wolt-receipt";
import type { ReceiptItem } from "../../src/lib/types";
import { woltReceiptText } from "../fixtures";

describe("receipt categorization", () => {
  it("treats Stockmann purchases as groceries and flowers as gifts", () => {
    const stockmann = parseWoltReceipt(
      woltReceiptText().replace("Test Burger Kitchen", "Stockmann"),
    );
    expect(stockmann?.valid).toBe(true);
    expect(
      stockmann?.items.every((item) => item.categoryId === "groceries"),
    ).toBe(true);
    const flowers = parseWoltReceipt(
      woltReceiptText()
        .replace("Test Burger Kitchen", "Studio Nelk")
        .replace("Burger with fries", "Hooajaline lillekimp")
        .replace("Burger 24%", "Hooajaline lillekimp 24%")
        .replace("with fries", ""),
    );
    expect(flowers?.valid).toBe(true);
    expect(flowers?.items[0].categoryId).toBe("gifts");
  });
  it.each([
    ["Huggies Pants Extra Care 80 Windeln", "children"],
    ["Püksmähkmed Pants", "children"],
    ["Pant C/0.10EUR", "deposits"],
    ["Beebispinat 100g", "groceries"],
    ["Alkoholivaba õlu Saku Rock Zero", "groceries"],
    ["SUN CITY PINEAPPLE 0.44L", "alcohol"],
    ["Toidulisand Kaltsium", "health"],
    ["H/PASTA ECODENTA 100ML", "personal_care"],
    ["Hambapasta lastele", "children"],
    ["Ultra Compact antibakteriaalsed üldpuhastuslapid", "household"],
    ["Grite paberkäterätt Blossom", "household"],
    ["SAN.SILIKOON FOME 310ML", "home_improvement"],
    ["Hooajaline lillekimp", "gifts"],
    ["Alufix nööritavad prügikotid 35L, 25tk", "household"],
    ["Majapid.pab. Rimi 2-kih. 600 leh.", "household"],
    ["Lehträtikud Rimi Smart, 2 kih., 120tk", "household"],
    ["Küpsetuspaber leht", "household"],
    ["Toidukile Supreme", "household"],
    ["Biolagunev kott, Rimi", "household"],
    ["Losjoon Kakaovõi", "personal_care"],
    ["Ziaja kreemjas intiimpesugeel niisutav", "personal_care"],
    ["Mulieres looduslik pesugeel", "household"],
    ["Niisked salvrätikud Water Wipes beebid. 48tk", "children"],
    ["3-vil.pud. raua. õun-pirn-pohl Nogel öko 100g", "children"],
    ["Kaerapud. porg-apr-pirn-õun Nogel &ko 100g", "children"],
    ["Batcon Hipp oun-banaan-kaer 12k 23g", "children"],
    ["Puuvil.Jogur.Kirsib.Oko Hipp Al.la 23gr", "children"],
    ["Lusikas scojustundlik Baboo 4k+ 2tk", "children"],
    [
      "Fluorecare Sars-Cov2 + A/B gripp + RSV antigeeni kiirtest ninast",
      "health",
    ],
    ["Asept antiseptiline sprei 0,1% 100ml", "health"],
    ["Toidul. vitam. C ICA ananassi maits. 20tabl.", "health"],
    ["Jääkuubikud puhastatud veest Rimi 1kg", "groceries"],
    ["WC puhastusvahend Domestos tsitrus", "household"],
    ["Hambavahepuhasti jordan 3in1 36 tk", "personal_care"],
    ["Sokolaadivahvlid Kinder Bueno Mini 108g", "sweets"],
  ])(
    "classifies %s without broad substring collisions",
    (description, category) => {
      expect(productCategory(description)).toBe(category);
    },
  );
  it.each([
    "Kalev Bitter eriti tume šokolaad 56% 100g",
    "SHOK.BATOON KOOKOSE 40G",
    "Küpsised Digestive Gullon 400g",
    "Kadakamarja-maasika toorjuustukook",
    "diskotamas Kookospiima-sidrunheinakook mõnusa mangoga",
    "Croissant pistaats",
    "Churros (5tk) & soolakaramellikaste",
    "Jäätis vanilli Vanilla Ninja 80g",
    "❄ Jäämari pulgajäätis kookose karamell meresoolaga",
    "Maiuspala 175g",
    "Piima- ja valge šoko",
    "GRANDINO kolme šok",
    "Mango-passioni jää",
    "Karamelli-meresool",
  ])("separates dessert %s from groceries", (description) => {
    expect(productCategory(description)).toBe("sweets");
  });
  it.each([
    "Proteiinibatoon šok. magusain. Nicks 50g",
    "Barebells batoon Cookies and Cream",
    "Nicks pähklibatoon krõbe mandel vegan",
    "Juustuküpsis",
    "Riisivahvlid",
    "Avokaado söömisküps Rimi",
    "Koogi küünlad 20tk",
    "Kookosjook lahja Santa Maria 250ml",
    "💫 UUS: 25 pitsa minipannkooki",
    "Santa Maria nisutortiljad suured",
    "Suitsulihapirukas",
    "Karastusjook šokolaadimaitseline",
    "Datlid Cookie Dough",
    "Sidrunijäätee",
  ])("keeps %s outside sweets", (description) => {
    expect(isSweetProduct(description)).toBe(false);
    expect(productCategory(description)).not.toBe("sweets");
  });
  it.each([
    ["IF P&C INSURANCE AS", ""],
    ["MKK*ekindlustus.if.ee", ""],
    [
      "SEB Life and Pension Baltic SE Eesti filiaal",
      "SEB laenukaitse kindlustuse maksekorraldus",
    ],
    ["IF P.C INSURANCE AS", "Ebaselge makse tagastus"],
  ])("recognizes insurance at %s", (merchant, description) => {
    expect(merchantCategory(merchant, description)).toBe("insurance");
  });
  it("does not treat ordinary bank payments as insurance", () => {
    expect(merchantCategory("SEB", "Laenu põhiosa")).not.toBe("insurance");
    expect(merchantCategory("Unknown", "", "6300")).toBe("insurance");
  });
  it("separates restaurant desserts from meals on Wolt receipts", () => {
    const receipt = parseWoltReceipt(
      woltReceiptText()
        .replace("Burger with fries", "Chocolate cake")
        .replace("Burger 24%", "Chocolate cake 24%")
        .replace("with fries", ""),
    );
    expect(receipt?.valid).toBe(true);
    expect(receipt?.items[0].categoryId).toBe("sweets");
  });
  it("reallocates vouchers after product overrides and keeps deposits out", () => {
    const item = (
      description: string,
      amount: number,
      categoryId: string,
    ): ReceiptItem => ({
      description,
      amount,
      categoryId,
      quantity: null,
      unit: null,
      manual: false,
    });
    const items = [
      item("Meal", 3000, "restaurants"),
      item("Jinro Soju 360ml", 1000, "alcohol"),
      item("Deposit", 100, "deposits"),
      item("Wolt payment discount · restaurants", -400, "restaurants"),
    ];
    const result = recategorizeWoltDiscounts(items);
    expect(result.slice(-2).map((i) => [i.categoryId, i.amount])).toEqual([
      ["restaurants", -300],
      ["alcohol", -100],
    ]);
    expect(result.reduce((n, i) => n + i.amount, 0)).toBe(3700);
  });
  it("moves an ordinary discount with its mapped product even without a voucher", () => {
    const items: ReceiptItem[] = [
      {
        description: "Baby puree",
        amount: 200,
        categoryId: "children",
        quantity: null,
        unit: null,
        manual: true,
      },
      {
        description: "Discount",
        amount: -20,
        categoryId: "groceries",
        quantity: null,
        unit: null,
        manual: false,
      },
    ];
    expect(recategorizeWoltDiscounts(items)[1].categoryId).toBe("children");
  });
  it("does not mix a wrapped Amazon product description into shipping", () => {
    const receipt = parseAmazonReceipt(
      `Invoice\nAmazon EU S.à r.l.\nInvoice date 02 October 2026\nInvoice number SYNTHETIC-1\nOrder number 111-2222222-3333333\nDescription Quantity Unit price VAT Gross price Total\nMemory card 1 10.00 EUR 24% 12.40 EUR 12.40 EUR\nwith SD adapter and a long warranty\nASIN: SYNTHETIC\nShipping 1.00 EUR 1.24 EUR 1.24 EUR\nDiscount -1.00 EUR -1.24 EUR -1.24 EUR\nInvoice total 12.40 EUR`,
    );
    expect(receipt?.valid).toBe(true);
    expect(
      receipt?.items.map((i) => [i.description, i.amount, i.categoryId]),
    ).toEqual([
      [
        "Memory card with SD adapter and a long warranty",
        1240,
        "uncategorized",
      ],
      ["Shipping", 124, "shipping"],
      ["Discount · Versandkosten", -124, "shipping"],
    ]);
  });
});
