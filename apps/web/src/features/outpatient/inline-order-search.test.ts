import { describe, expect, it } from 'vitest'
import { extractPinyinInitials, matchesInlineCatalogQuery } from './inline-order-search.ts'

describe('inline-order-search', () => {
  it('extracts pinyin initials and preserves ASCII/digits', () => {
    const initials = extractPinyinInitials('高敏肌钙蛋白T')
    expect(initials.endsWith('t')).toBe(true)
    expect(extractPinyinInitials('12导联ECG')).toContain('12')
    expect(extractPinyinInitials('12导联ECG')).toContain('ecg')
  })

  it('matches Chinese name, code, multi-term query, and pinyin initials', () => {
    const dxFields = ['稳定型心绞痛', 'I20.800', '本院常用']
    expect(matchesInlineCatalogQuery('', dxFields)).toBe(true)
    expect(matchesInlineCatalogQuery('心绞痛', dxFields)).toBe(true)
    expect(matchesInlineCatalogQuery('i20.8', dxFields)).toBe(true)
    expect(matchesInlineCatalogQuery('稳定 I20', dxFields)).toBe(true)
    expect(matchesInlineCatalogQuery('xjt', dxFields)).toBe(true)
    expect(matchesInlineCatalogQuery('wdxxjt', dxFields)).toBe(true)
    expect(matchesInlineCatalogQuery('高血压', dxFields)).toBe(false)
  })

  it('matches common medication and lab abbreviations via pinyin initials', () => {
    expect(matchesInlineCatalogQuery('aspl', ['阿司匹林肠溶片', '100mg'])).toBe(true)
    expect(matchesInlineCatalogQuery('mtle 47.5', ['琥珀酸美托洛尔缓释片', '47.5mg'])).toBe(true)
    expect(matchesInlineCatalogQuery('xcg', ['血常规（五分类）', '58410-2'])).toBe(true)
    expect(matchesInlineCatalogQuery('xdt', ['常规 12 导联心电图', 'ECG-12'])).toBe(true)
  })
})
