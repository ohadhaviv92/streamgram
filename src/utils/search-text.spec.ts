import { cleanSearchText, foldArabic, normalizeSearchText } from "./search-text";

describe("Arabic search text", () => {
  it.each([
    ["أهل الغرام", "اهل الغرام"],
    ["باب الحارة", "باب الحاره"],
    ["ليالي الحلمية", "ليالى الحلميه"],
    ["الحلقة 5", "الحلقة ٥"],
    ["الحلقة 5", "الحلقة ۵"],
    ["باب الحارة", "بـاب الـحـارة"],
    ["باب الحارة", "بَاب الحَارَة"],
  ])("treats %s and %s as the same text", (left, right) => {
    expect(normalizeSearchText(left)).toBe(normalizeSearchText(right));
  });

  it.each([
    ["الموسم الأول", "الموسم 1"],
    ["الموسم الثانى", "الموسم 2"],
    ["الموسم الثاني والأخير", "الموسم 2 والاخير"],
    ["الموسم العاشر", "الموسم 10"],
    ["الموسم الثاني عشر", "الموسم الثاني عشر"],
    ["الموسم الخامس والعشرون", "الموسم الخامس والعشرون"],
  ])("reads the season in %s", (text, expected) => {
    expect(normalizeSearchText(text)).toBe(expected);
  });

  it("keeps different titles different", () => {
    expect(normalizeSearchText("باب الحارة")).not.toBe(normalizeSearchText("باب الحديد"));
  });

  it("keeps the original spelling when only cleaning", () => {
    expect(cleanSearchText("باب_الحارة")).toBe("باب الحارة");
  });

  it.each(["Spider-Man 2", "הארי פוטר", "Война и мир", "capítulo 5"])("does not fold %s", (text) => {
    expect(foldArabic(text)).toBe(text);
    expect(normalizeSearchText(text)).toBe(cleanSearchText(text));
  });
});
