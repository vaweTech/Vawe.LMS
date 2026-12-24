function displayAnswer(question, value) {
  if (value === undefined || value === null || value === "") return "";
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "number" && Array.isArray(question?.options)) {
          return question.options[item] ?? `Option ${item + 1}`;
        }
        return String(item);
      })
      .join(", ");
  }
  if (typeof value === "number" && Array.isArray(question?.options)) {
    return String(question.options[value] ?? `Option ${value + 1}`);
  }
  return String(value).trim();
}

export function getResponseAnswers(response, questions) {
  const direct = Object.fromEntries(
    (questions || [])
      .filter((question) => Object.prototype.hasOwnProperty.call(response || {}, question.id))
      .map((question) => [question.id, response[question.id]])
  );
  const nested = response?.answers;
  return nested && typeof nested === "object" && !Array.isArray(nested)
    ? { ...direct, ...nested }
    : direct;
}

export function buildAdmissionDetails(response, questions) {
  const answers = getResponseAnswers(response, questions);
  return Object.fromEntries(
    (questions || [])
      .map((question) => [question.title || question.id, displayAnswer(question, answers[question.id])])
      .filter(([, value]) => value)
  );
}

export function getAdmissionDetail(details, keywords) {
  const entries = Object.entries(details || {});
  const match = entries.find(([label, value]) => {
    const text = String(label).toLowerCase();
    return keywords.some((keyword) => text.includes(keyword)) && String(value || "").trim();
  });
  return match ? String(match[1]).trim() : "";
}

export function getAdmissionEmail(response, questions) {
  const answers = getResponseAnswers(response, questions);
  const question = (questions || []).find(
    (item) => item.type === "email" || String(item.title || "").toLowerCase().includes("email")
  );
  return question ? displayAnswer(question, answers[question.id]).toLowerCase() : "";
}

export function mergeAdmissionResponseIntoStudent(student, response, questions) {
  const admissionDetails = buildAdmissionDetails(response, questions);
  const college =
    student?.college ||
    student?.collegeName ||
    student?.collegeUniversity ||
    getAdmissionDetail(admissionDetails, ["college", "university", "institution"]);
  const phone = student?.phone || student?.phone1 || getAdmissionDetail(admissionDetails, ["phone", "mobile", "whatsapp"]);
  const fatherName = student?.fatherName || getAdmissionDetail(admissionDetails, ["father"]);

  return {
    ...student,
    ...(Object.keys(admissionDetails).length ? { admissionDetails } : {}),
    ...(college ? { college, collegeName: college, collegeUniversity: college } : {}),
    ...(phone ? { phone, phone1: student?.phone1 || phone } : {}),
    ...(fatherName ? { fatherName } : {}),
  };
}
