/*
 * Copyright Red Hat, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import { useState } from 'react';
import { stringifyEntityRef } from '@backstage/catalog-model';
import {
  configApiRef,
  discoveryApiRef,
  fetchApiRef,
} from '@backstage/core-plugin-api';
import { entityRouteRef } from '@backstage/plugin-catalog-react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SoftwareIndexPage } from '../../catalog/SoftwareIndexPage';
import { fixtureEntity } from '../../testUtils/fixtures';
import { GradeNotifications } from './GradeNotifications';

const response = (json: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
  } as Response);
const editionId = '0d561f2e-0997-494b-b770-78fe05befc21';
const base = 'http://localhost/api/software-index';
async function renderNotifications(
  element: JSX.Element,
  fetch: jest.Mock,
  enabled = true,
  route = `/software-index?edition=${editionId}`,
) {
  await renderInTestApp(
    <TestApiProvider
      apis={[
        [configApiRef, { getOptionalBoolean: () => enabled }],
        [discoveryApiRef, { getBaseUrl: async () => base }],
        [fetchApiRef, { fetch }],
      ]}
    >
      {element}
    </TestApiProvider>,
    {
      routeEntries: [route],
      mountedRoutes: { '/catalog/:namespace/:kind/:name': entityRouteRef },
    },
  );
}

describe('personal notification controls and digests', () => {
  it.each(['repository', 'listing', 'team'] as const)(
    'writes and resets the signed-in user’s %s preference',
    async kind => {
      const entity = fixtureEntity(kind);
      const targetRef = stringifyEntityRef(entity);
      const scope = kind === 'listing' ? 'product listing' : kind;
      const fetch = jest
        .fn()
        .mockResolvedValueOnce(
          response({ enabled: true, preference: 'default' }),
        )
        .mockResolvedValueOnce(response({ enabled: false, preference: 'mute' }))
        .mockResolvedValueOnce(
          response({ enabled: true, preference: 'default' }),
        );
      const user = userEvent.setup();
      await renderNotifications(<GradeNotifications entity={entity} />, fetch);
      expect(
        await screen.findByText(`Your ${scope} subscription is on by default.`),
      ).toBeInTheDocument();
      expect(fetch.mock.calls[0][0]).toBe(
        `${base}/subscriptions?${new URLSearchParams({ targetRef })}`,
      );
      await user.click(screen.getByRole('radio', { name: 'Mute' }));
      expect(
        await screen.findByText(`Your ${scope} subscription is off.`),
      ).toBeInTheDocument();
      await user.click(screen.getByRole('radio', { name: 'Use default' }));
      expect(
        await screen.findByText(`Your ${scope} subscription is on by default.`),
      ).toBeInTheDocument();
      expect(
        fetch.mock.calls
          .slice(1)
          .map(([url, init]) => [url, init.method, JSON.parse(init.body)]),
      ).toEqual([
        [`${base}/subscriptions`, 'PUT', { targetRef, preference: 'mute' }],
        [`${base}/subscriptions`, 'PUT', { targetRef, preference: 'default' }],
      ]);
    },
  );

  it('ignores a late response after navigating to another entity', async () => {
    const user = userEvent.setup();
    let resolveFirst!: (r: Response) => void;
    const fetch = jest
      .fn()
      .mockReturnValueOnce(
        new Promise<Response>(r => {
          resolveFirst = r;
        }),
      )
      .mockResolvedValueOnce(
        response({ enabled: false, preference: 'default' }),
      );
    function Navigation() {
      const [index, setIndex] = useState(1);
      return (
        <>
          <button onClick={() => setIndex(2)}>Next entity</button>
          <GradeNotifications entity={fixtureEntity('repository', index)} />
        </>
      );
    }
    await renderNotifications(<Navigation />, fetch);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Next entity' }));
    expect(
      await screen.findByText(
        'Your repository subscription is off by default.',
      ),
    ).toBeInTheDocument();
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () =>
      resolveFirst(response({ enabled: true, preference: 'follow' })),
    );
    expect(
      screen.getByText('Your repository subscription is off by default.'),
    ).toBeInTheDocument();
  });

  it('loads the signed-in edition and links from historical evidence to current repository and team pages', async () => {
    const fetch = jest.fn().mockResolvedValue(
      response({
        entries: [
          {
            targetRef: 'resource:pyxis/repository-1',
            title: 'Repo 1',
            description: 'Image x (amd64) moved from B to C.',
            observedAt: '2026-10-13T12:00:00Z',
          },
          {
            targetRef: 'group:pyxis/team-2',
            title: 'Team 2',
            description: 'Member jo was not found in LDAP.',
            observedAt: '2026-10-13T12:15:00Z',
          },
        ],
      }),
    );
    await renderNotifications(<SoftwareIndexPage />, fetch);
    expect(
      await screen.findByText('Image x (amd64) moved from B to C.'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'View current repository grades' }),
    ).toHaveAttribute('href', '/catalog/pyxis/resource/repository-1/grades');
    expect(
      screen.getByRole('link', { name: 'View current team' }),
    ).toHaveAttribute('href', '/catalog/pyxis/group/team-2');
    expect(fetch).toHaveBeenCalledWith(
      `${base}/editions/${editionId}`,
      expect.anything(),
    );
  });

  it('shows an unavailable edition when the account cannot read it', async () => {
    await renderNotifications(
      <SoftwareIndexPage />,
      jest.fn().mockResolvedValue(response({}, 404)),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This digest is unavailable for your account.',
    );
    expect(
      screen.queryByRole('link', { name: 'View current repository grades' }),
    ).not.toBeInTheDocument();
  });

  it('makes no notification requests when the feature is disabled', async () => {
    const fetch = jest.fn();
    await renderNotifications(
      <>
        <GradeNotifications entity={fixtureEntity('repository')} />
        <SoftwareIndexPage />
      </>,
      fetch,
      false,
    );
    expect(screen.getByText('This digest is unavailable.')).toBeInTheDocument();
    expect(
      screen.queryByRole('radio', { name: 'Follow' }),
    ).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });
});
