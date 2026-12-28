// ESPN starts counting again after the regular season: every bowl and playoff game is
// "week 1" of season type 3. Filed under that number they land in September, so the
// postseason gets a week of its own, past any the regular season reaches.

/** Where every postseason game is filed, from the first bowl to the title game. */
export const BOWLS = 21;

/** The week we file a game under, from ESPN's season type (2 = regular season) and week. */
export const fileWeek = (type: number, week: number) => (type > 2 ? BOWLS : week);

export const weekName = (week: number) => (week === BOWLS ? 'Bowls' : `Week ${week}`);

/** The same, short enough for a tab. */
export const weekTab = (week: number) => (week === BOWLS ? 'BOWLS' : String(week));
