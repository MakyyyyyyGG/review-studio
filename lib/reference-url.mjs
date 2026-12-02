export function normalizeTrustedReferenceUrl(rawUrl) {
  const clean = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!clean) {
    return { valid: false, error: "Inspiration link cannot be empty." };
  }

  if (/[\0\r\n]/.test(clean)) {
    return { valid: false, error: `"${clean}" is not a valid HTTPS URL.` };
  }

  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return { valid: false, error: `"${clean}" is not a valid HTTPS URL.` };
  }

  if (parsed.protocol !== "https:") {
    return { valid: false, error: `Inspiration link must use https:// ("${clean}").` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: "Inspiration links cannot include embedded credentials." };
  }

  if (parsed.port) {
    return { valid: false, error: "Inspiration links cannot specify a custom port." };
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname || "/";
  if (pathname.includes("\\")) {
    return { valid: false, error: "Inspiration link contains an invalid path." };
  }

  const segments = pathname.split("/").filter(Boolean);
  const decodedSegments = [];
  for (const seg of segments) {
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return { valid: false, error: "Inspiration link contains invalid URL encoding." };
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return { valid: false, error: "Inspiration link contains an unsafe path segment." };
    }
    decodedSegments.push(decoded);
  }

  const trailingSlash = pathname.endsWith("/") ? "/" : "";
  let source = null;
  let sourceLabel = null;
  let canonicalSegments = segments;

  if (host === "figma.com" || host === "www.figma.com") {
    if ((segments[0] === "design" || segments[0] === "file") && segments.length >= 2) {
      canonicalSegments = ["design", ...segments.slice(1)];
      source = "figma";
      sourceLabel = "Figma";
    } else if (segments[0] === "community" && segments[1] === "file" && segments.length >= 3) {
      source = "figma";
      sourceLabel = "Figma";
    } else {
      return {
        valid: false,
        error: "Figma inspiration links must point to a public /design/, /file/, or /community/file/ URL.",
      };
    }
  } else if (host === "framer.com" || host === "www.framer.com") {
    parsed.hostname = "www.framer.com";
    if (segments[0] === "community" && segments[1] === "gallery") {
      source = "framer";
      sourceLabel = "Framer";
    } else if (segments[0] === "gallery") {
      canonicalSegments = ["community", ...segments];
      source = "framer";
      sourceLabel = "Framer";
    } else {
      return {
        valid: false,
        error: "Framer inspiration links must point to an official www.framer.com/community/gallery/ showcase URL.",
      };
    }
  } else if (host === "awwwards.com" || host === "www.awwwards.com") {
    parsed.hostname = "www.awwwards.com";
    if (segments[0] === "sites" && segments.length >= 2) {
      source = "awwwards";
      sourceLabel = "Awwwards";
    } else {
      return {
        valid: false,
        error: "Awwwards inspiration links must point to an awwwards.com/sites/ entry URL.",
      };
    }
  } else {
    return {
      valid: false,
      error:
        "Inspiration links must be public Figma design/community files, official Framer gallery entries, or Awwwards /sites/ URLs.",
    };
  }

  parsed.pathname = `/${canonicalSegments.join("/")}${trailingSlash}`;

  const lastSeg = decodedSegments[decodedSegments.length - 1] || source;
  return {
    valid: true,
    url: parsed.toString(),
    source,
    sourceLabel,
    defaultTitle: lastSeg.replace(/[-_]+/g, " ").trim() || source,
  };
}
