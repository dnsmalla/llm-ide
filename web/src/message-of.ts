/** The message of a thrown value, cut to 500 characters, else `fallback`. */
export const messageOf = (e: unknown, fallback = "Something went wrong."): string => (e instanceof Error && e.message ? e.message.slice(0, 500) : fallback);
