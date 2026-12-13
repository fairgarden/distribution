/**
 * What the site this app is on is called, and the logo it shows there, as the
 * build was given them: `brand/` in the repository that deploys it, read by
 * `withBrand` (`with-brand.ts`). They are in the bundle, so a page has both in
 * its first HTML, and asks nobody.
 *
 * Only for a deployment of one site (`FG_TENANT`). One that serves many is told
 * each site's by the id service, which keeps them.
 *
 * For an app's own code, in the browser as well, so it has nothing of Node's.
 */

/** One picture of a logo: where it is, and its proportions, so that nothing moves when it loads. */
export interface BrandImage {
  url: string
  width: number
  height: number
}

/** As the id service's `brands/<client ID>` gives it. */
export interface BrandLogo {
  light: BrandImage
  /** For dark pages, where the light one does not do. */
  dark: BrandImage | null
}

export interface Brand {
  name: string
  logo: BrandLogo | null
}

/** Everything a build is given: each language's name, and every service's logo. */
export interface BuiltBrand {
  name: string
  /** What it is called in a language where that is not `name`. */
  names: Record<string, string>
  site: BrandLogo | null
  services: Record<string, BrandLogo>
}

let parsed: { from: string; brand: BuiltBrand } | undefined

/**
 * The site's name in a language, and the logo of one service on it, by its
 * client ID, or else the site's. Undefined when the build was given none, or
 * serves many sites: ask the id service then.
 *
 * `process.env.FG_BRAND` is written out in full because Next only substitutes
 * a literal member access, with what `withBrand` put in its `env` config.
 */
export const builtBrand = (service: string, locale?: string): Brand | undefined => {
  const from = process.env.FG_BRAND
  if (!from) return undefined
  if (parsed?.from !== from) parsed = { from, brand: JSON.parse(from) as BuiltBrand }
  const { name, names, site, services } = parsed.brand
  return {
    name: (locale !== undefined && names[locale]) || name,
    logo: (Object.hasOwn(services, service) ? services[service] : undefined) ?? site,
  }
}
