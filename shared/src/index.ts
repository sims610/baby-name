/** Public user shape returned by the auth endpoints. */
export interface User {
  id: string;
  name: string;
  email: string;
}

export type NameGender = 'boy' | 'girl';

/** A name a user saved as a favorite. */
export interface FavoriteName {
  name: string;
  gender?: NameGender;
  /** Set when this name was saved as a modern take on another name (usually one from the family tree). */
  variantOf?: string;
}

/** A modern version of a name, with how it connects to the original. */
export interface NameModernization {
  name: string;
  reason: string;
}

/** A name to show the user, with where it comes from and what it means. */
export interface BabyName {
  name: string;
  gender: NameGender;
  origin: string;
  meaning: string;
  /**
   * Set when the name is in the linked partner's family tree: 'partner' if only
   * there, 'both' if it's in the user's tree too. Absent for the user's own names.
   */
  tree?: 'partner' | 'both';
}

/** Where a first name comes from and what it means. */
export interface NameInfo {
  name: string;
  origin: string;
  meaning: string;
}

/** Who can see a user's favorites. */
export type FavoritesVisibility = 'private' | 'partner' | 'public';

/** What anyone with a user's share link sees. */
export interface SharedFavorites {
  /** The owner's first name only. */
  name: string;
  favorites: FavoriteName[];
  /** Top picks, best first. */
  shortlist: string[];
}

/** The account a user linked with to compare favorites. */
export interface Partner {
  name: string;
  email: string;
}

/** Favorites compared with the linked partner's. */
export interface PartnerMatches {
  partner: Partner;
  /** False when the partner keeps their favorites private; the lists below are then empty. */
  shared: boolean;
  matches: FavoriteName[];
  onlyYou: FavoriteName[];
  onlyPartner: FavoriteName[];
  /** Reactions to each other's favorites, keyed by name. Empty when not shared. */
  reactions: {
    /** Yours, on names only your partner liked. */
    yours: Record<string, NameReaction>;
    /** Your partner's, on names only you liked. */
    theirs: Record<string, NameReaction>;
  };
}

/** How someone feels about a name in their partner's favorites. */
export type NameReaction = 'love' | 'cute' | 'maybe';

/** Which partner notifications a user wants. Both on unless turned off. */
export interface NotificationPreferences {
  /** When the partner reacts to one of your names. */
  reactions: boolean;
  /** A summary after the partner likes new names (including new matches). */
  partnerLikes: boolean;
}

/** An ancestor who carried a first name. */
export interface NameRoot {
  fullName: string;
  /** e.g. "great-grandmother" */
  relation: string;
  birthYear?: number;
  /** True when this ancestor is in the linked partner's tree, not the user's. */
  fromPartner?: boolean;
}

/** The WikiTree member a user connected through WikiTree's clientLogin flow. */
export interface WikiTreeUser {
  userId: number;
  userName: string;
}

/**
 * One ancestor read from a GEDCOM file in the browser. Only these fields are sent
 * to the server, never the file itself. `degrees` is the generation: 1 a parent,
 * 2 a grandparent, and so on.
 */
export interface GedcomAncestor {
  firstName?: string;
  lastName?: string;
  gender?: 'Male' | 'Female';
  /** The birth year as text, e.g. "1902", when the file has one. */
  birthDate?: string;
  degrees: number;
}

/** A family tree the user imported from a GEDCOM file. */
export interface GedcomImport {
  fileName: string;
  /** How many different first names the import gave. */
  nameCount: number;
  /** Milliseconds since the epoch. */
  importedAt: number;
}

/** What a visitor submits through the Contact form. */
export interface ContactMessageInput {
  name: string;
  email: string;
  phone?: string;
  message: string;
}
