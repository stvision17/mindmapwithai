/** Everything that names or colours the product. Shared code reads these; the brand folders fill them. */
export interface Brand {
  /** Product name in running text, tab titles and exports. */
  name: string;
  /** Page description (meta). */
  description: string;
  /** The two big lines on the login page. */
  loginHeadline: [string, string];
  /** The small line under the login headline. */
  loginTags: string;
  /** Login illustration: the centre node and the five branch labels (top-right, right, bottom-right, top-left, bottom-left). */
  loginArt: { center: string; labels: [string, string, string, string, string] };
  /** Company line under the login copy; null shows none. */
  company: string | null;
  /** Mail subject prefix, with its trailing space. */
  mailPrefix: string;
  /** Calendar (ICS) name. */
  calendarName: string;
  /** Author written into exported files. */
  exportAuthor: string;
  /** Top folder created in a connected external drive. */
  driveFolder: string;
  /** PDF accent colour: this brand's white-theme --primary. */
  exportPrimary: string;
}
