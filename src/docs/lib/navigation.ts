import { pages } from './docs'

export const navigation = Array.from(new Set(pages.map(page => page.group)), label => ({
  label,
  items: pages.filter(page => page.group === label).map(page => ({
    label: page.title, href: '/docs/' + page.slug,
  })),
}))

export const searchItems = pages.flatMap(page => [
  { label: page.title, group: page.group, description: page.description, href: '/docs/' + page.slug, terms: '' },
  ...page.sections.map(section => ({
    label: section.title, group: page.title, description: section.paragraphs?.[0] ?? '',
    href: '/docs/' + page.slug + '#' + section.id,
    terms: [section.paragraphs, section.table?.rows, section.code?.code, section.list, section.note?.body].flat(2).join(' '),
  })),
])
