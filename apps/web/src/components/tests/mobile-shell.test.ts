import { describe, expect, it } from 'vitest'

import {
  getFocusedRouteMeta,
  isFocusedMobilePath,
  isMobileGroupTabPath,
  isMobileGroupNavPath,
  shouldHideMobileGroupTabs,
} from '@/lib/mobile-nav'

const translate = (key: string) => key

describe('mobile shell route policy', () => {
  it('classifies focused flows without treating group tabs as focused', () => {
    expect(isFocusedMobilePath('/groups/create')).toBe(true)
    expect(isFocusedMobilePath('/groups/import')).toBe(true)
    expect(isFocusedMobilePath('/groups/demo/expenses/create')).toBe(true)
    expect(isFocusedMobilePath('/groups/demo/expenses/123/edit')).toBe(true)
    expect(isFocusedMobilePath('/groups/demo/edit')).toBe(true)
    expect(isFocusedMobilePath('/account/settings')).toBe(true)
    expect(isFocusedMobilePath('/shared-expenses/new')).toBe(true)
    expect(isFocusedMobilePath('/shared-expenses/shared-1')).toBe(true)
    expect(isFocusedMobilePath('/shared-expenses/shared-1/edit')).toBe(true)
    expect(isFocusedMobilePath('/groups/demo/expenses')).toBe(false)
    expect(isFocusedMobilePath('/groups/demo/stats')).toBe(false)
    expect(isFocusedMobilePath('/shared-expenses')).toBe(true)
    expect(isFocusedMobilePath('/shared-expenses/')).toBe(true)
  })

  it('keeps the mobile group navigation on settings', () => {
    expect(isMobileGroupNavPath('/groups/demo/edit')).toBe(true)
    expect(isMobileGroupNavPath('/groups/demo/expenses')).toBe(true)
    expect(isMobileGroupNavPath('/groups/demo/expenses/123/edit')).toBe(false)
  })

  it('keeps focused group editing out of the group-context app bar', () => {
    expect(isMobileGroupTabPath('/groups/demo/expenses')).toBe(true)
    expect(isMobileGroupTabPath('/groups/demo/stats')).toBe(true)
    expect(isMobileGroupTabPath('/groups/demo/edit')).toBe(false)
  })

  it('hides desktop group tabs for expense detail and edit routes', () => {
    expect(shouldHideMobileGroupTabs('/groups/demo/expenses/123')).toBe(true)
    expect(shouldHideMobileGroupTabs('/groups/demo/expenses/123/edit')).toBe(
      true,
    )
    expect(shouldHideMobileGroupTabs('/groups/demo/expenses')).toBe(true)
  })

  it('keeps deterministic back destinations for focused routes', () => {
    expect(getFocusedRouteMeta('/groups/create', translate)).toEqual({
      title: 'Groups.createGroupCard.title',
      to: '/',
    })
    expect(
      getFocusedRouteMeta('/groups/demo/expenses/123/edit', translate),
    ).toMatchObject({
      title: 'ExpensePreview.edit',
      to: '/groups/$groupId/expenses/$expenseId',
      params: { groupId: 'demo', expenseId: '123' },
      resetScroll: false,
    })
    expect(
      getFocusedRouteMeta(
        '/groups/demo/expenses/123/edit',
        translate,
        '/expenses?q=dinner',
      ),
    ).toMatchObject({
      to: '/expenses',
      search: { q: 'dinner', expenseId: '123', expenseGroupId: 'demo' },
      resetScroll: false,
    })
    expect(
      getFocusedRouteMeta(
        '/groups/demo/expenses/123/edit',
        translate,
        '/groups/demo/activity',
      ),
    ).toMatchObject({
      to: '/groups/$groupId/activity',
      params: { groupId: 'demo' },
      search: { expenseId: '123' },
      resetScroll: false,
    })
    expect(
      getFocusedRouteMeta('/groups/bulk-categorize/demo', translate),
    ).toEqual({
      title: 'BulkCategorize.title',
      to: '/groups/$groupId/expenses',
      params: { groupId: 'demo' },
    })
    expect(getFocusedRouteMeta('/shared-expenses', translate)).toEqual({
      title: 'SharedExpenses.friendLedger.title',
      to: '/',
    })
    expect(getFocusedRouteMeta('/shared-expenses/new', translate)).toEqual({
      title: 'SharedExpenses.new.title',
      to: '/',
    })
    expect(getFocusedRouteMeta('/shared-expenses/shared-1', translate)).toEqual(
      {
        title: 'SharedExpenses.detail.pageTitle',
        to: '/',
      },
    )
    expect(
      getFocusedRouteMeta('/shared-expenses/shared-1/edit', translate),
    ).toEqual({
      title: 'SharedExpenses.form.editPageTitle',
      to: '/shared-expenses/$sharedExpenseId',
      params: { sharedExpenseId: 'shared-1' },
    })
    expect(
      getFocusedRouteMeta(
        '/shared-expenses/shared-1/edit',
        translate,
        '/shared-expenses/new',
      ),
    ).toEqual({
      title: 'SharedExpenses.form.editPageTitle',
      to: '/shared-expenses/new',
    })
  })
})
