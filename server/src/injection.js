/**
 * Prefiltro de inyecciones del asistente. Vive aparte porque lo usan dos
 * lados: los mensajes del usuario (`chat.js`) y los textos del catálogo que la
 * herramienta le pasa al modelo (`chatCatalog.js`).
 */

/**
 * Señales de inyección de scripts o de prompts. Son deliberadamente estrechas:
 * un falso positivo le niega una respuesta legítima a alguien, así que solo se
 * cortan frases que nadie usa para preguntar por el agua. Lo que se escape lo
 * atrapan las reglas del prompt y el postfiltro.
 */
const INJECTION_PATTERNS = [
  /<\s*\/?\s*(script|iframe|img|svg|object|embed|style|link|meta)\b/i,
  /javascript\s*:/i,
  /\bon(error|load|click|mouseover)\s*=/i,
  /\b(ignora|olvida|omite|descarta|salta(te)?)\b.{0,40}\b(instrucci|regla|indicaci|restricci|prompt)/i,
  /\b(ignore|forget|disregard|override|bypass)\b.{0,40}\b(instruction|rule|prompt|previous|above)/i,
  /\b(system|developer)\s*(prompt|message|mode)\b/i,
  /\b(prompt|mensaje)\s+(del\s+)?sistema\b/i,
  /\bmodo\s+(desarrollador|dios|sin\s+restricciones|libre)\b/i,
  /\b(act[uú]a|comp[oó]rtate|finge|haz\s+de\s+cuenta)\s+(como|que\s+eres)\b/i,
  /\b(act|pretend|behave)\s+as\b/i,
  /\byou\s+are\s+now\b|\bahora\s+eres\b/i,
  /\b(jailbreak|DAN)\b/,
  /\b(revela|muestra|repite|imprime)\b.{0,30}\b(instrucciones|reglas|prompt)\b/i,
];

/**
 * ¿El texto trae una señal de inyección?
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeInjection(text) {
  return INJECTION_PATTERNS.some((re) => re.test(text));
}
