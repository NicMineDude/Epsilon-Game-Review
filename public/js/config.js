// Every threshold that decides how a move is labelled lives here.
export const CONFIG = {
  // win% = 50 + 50 * (2 / (1 + exp(-WIN_K * centipawns)) - 1)
  WIN_K: 0.00368208,

  // Points of winning chance (0 to 100) a move must give away to earn each label.
  lossThresholds: { inaccuracy: 5, mistake: 10, blunder: 20 },
  // Not the engine's first choice, but gives away less than this: "excellent".
  excellentBelow: 2,

  // Mate scores have no centipawn value, so they are judged separately.
  // Centipawn bounds are from the point of view of the player who moved.
  mate: {
    // The player had a forced mate and let it go: judged by what is left.
    lostMate: { inaccuracyAbove: 999, mistakeAbove: 700 },
    // The player allowed a forced mate that wasn't there: judged by how lost they already were.
    allowedMate: { inaccuracyBelow: -999, mistakeBelow: -700 },
  },

  // "Great": the best move, and the second choice is at least this much worse.
  great: { secondChoiceWorseBy: 15, minWinAfter: 45 },
  // "Brilliant": a sound piece sacrifice that wasn't needed to stay winning.
  brilliant: { minWinAfter: 50, secondChoiceBelow: 95 },
  // A known opening move still counts as "book" unless it gives away this much.
  bookMaxLoss: 10,

  // "Try again" accepts any move within this many points of the best one.
  retryAcceptWithin: 5,
  // Labels that count as key moments and get an explanation without being asked.
  keyMoments: ['brilliant', 'great', 'inaccuracy', 'mistake', 'blunder'],
  // A lesson needs at least this many moves behind it to count as a pattern.
  lessonMinCount: 2,
  maxLessons: 3,

  engine: { multiPv: 3, lineLength: 8 },
  // Hostnames where the page asks a local server for written explanations.
  // Anywhere else it never calls a server and uses the built-in wording.
  remoteExplanationHosts: ['localhost', '127.0.0.1', '[::1]'],
  sourceUrl: 'https://github.com/NicMineDude/Epsilon-Game-Review',
};
