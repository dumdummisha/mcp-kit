// A path as the user reads it: the home folder as ~ and a path under it as ~/..., any other path as it is. Only a path
// value is shown so, before it goes into a text: a text that holds one, an error's included, is never rewritten, since
// only the value says where a path begins and ends.
export const shownPath = (path: string, userHome: string): string => {
  if (path === userHome) {
    return '~'
  }

  return path.startsWith(`${userHome}/`) ? `~${path.slice(userHome.length)}` : path
}
