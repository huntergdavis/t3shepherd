const originalError = console.error;
console.error = (...args) => {
  if (String(args[0]).startsWith("[bootstrap-timing]")) throw new Error("synthetic bootstrap timing logger failure");
  originalError(...args);
};
