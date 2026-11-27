export async function readQuickLoad(request, validArchive) {
  // The revision travels with its bytes in one authenticated response. Do not
  // change the current engine until the entire archive has been checked.
  const response = await request();
  if (response.status === 404) return null;
  const revision = response.headers.get("etag");
  if (!response.ok || !revision) throw new Error("Could not read the quick save.");
  const archive = new Uint8Array(await response.arrayBuffer());
  if (!await validArchive(archive)) throw new Error("The saved DOS archive does not match this game configuration.");
  return {revision, archive};
}
