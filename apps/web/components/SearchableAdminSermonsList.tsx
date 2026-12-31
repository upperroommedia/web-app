import { phase, milestone } from '../utils/pageTiming';
import { useResultsStart } from '../hooks/useResultsStart';
import {
  type ComponentProps,
  FunctionComponent,
  useCallback,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
} from 'react';
import { Configure, InstantSearch } from 'react-instantsearch';
import Stack from '@mui/material/Stack';
import Button from '@mui/material/Button';
import CustomPagination from './algoliaComponents/CustomPagination';
import SearchResultSermonList, { SermonRowsLoading, SermonsHeading, sermonListSx } from './SearchResultSermonsList';
import { createResumableSearchClient } from '../utils/resumableSearchClient';
import CustomSearchBox, { SearchBoxField } from './algoliaComponents/CustomSearchBox';
import Box from '@mui/material/Box';
import CustomRefinementList from './algoliaComponents/CustomRefinementList';
import useAuth from '../context/user/UserContext';
import Typography from '@mui/material/Typography';
import List from '@mui/material/List';
import Alert from '@mui/material/Alert';
import IconButton from '@mui/material/IconButton';
import FilterIcon from '@mui/icons-material/FilterAlt';
import AnimateHeight from 'react-animate-height';
import { SxProps, Theme } from '@mui/system';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useAlgoliaSearch } from '../context/search/AlgoliaSearchContext';

function FilterButton({ onToggle }: { onToggle: () => void }) {
  return (
    <IconButton onClick={onToggle} sx={{ display: { xs: 'block', lg: 'none' } }} aria-label="Toggle filters">
      <FilterIcon />
    </IconButton>
  );
}

function AdminSermonFilters({ sx }: { sx?: SxProps<Theme> }) {
  return (
    <Stack
      sx={{
        flex: 1,
        minWidth: 0,
        width: '100%',
        alignItems: 'stretch',
        px: { xs: 1, lg: 0 },
        position: { lg: 'sticky' },
        top: { lg: 16 },
        alignSelf: { lg: 'start' },
        ...sx,
      }}
    >
      <Stack
        gap={{ xs: 1.5, lg: 2 }}
        alignItems="start"
        border={{ xs: 1, lg: 0 }}
        borderRadius={1}
        p={{ xs: 1.5, lg: 2 }}
        width="100%"
        minWidth={0}
        boxSizing="border-box"
      >
        <CustomRefinementList attribute="status.subsplash" title="Subsplash Status" />
        <CustomRefinementList attribute="status.soundCloud" title="SoundCloud Status" />
        <CustomRefinementList
          attribute="speakers.name"
          limit={5}
          showMore={true}
          showMoreLimit={25}
          searchable
          searchablePlaceholder="Search Speakers"
          sortBy={['isRefined:desc', 'count:desc', 'name:asc']}
          title="Speakers"
        />
      </Stack>
    </Stack>
  );
}

function MobileFilterSection({ onToggle }: { onToggle: () => void }) {
  return (
    <Box data-guide="search" sx={{ width: 1, maxWidth: 1200 }}>
      <CustomSearchBox TextFieldEndAdornment={<FilterButton onToggle={onToggle} />} />
    </Box>
  );
}

/** InstantSearch renders nothing until it has started, one painted frame after
 * it mounts. Hold the same layout until its children exist. */
function Started({ onChange }: { onChange: (started: boolean) => void }) {
  useLayoutEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, [onChange]);
  return null;
}

function StartingList({ hiddenSermonIds }: { hiddenSermonIds: string[] }) {
  return (
    <Stack inert aria-label="Loading sermons" aria-busy="true" alignItems="center" gap={{ xs: 0.5, sm: 1 }}>
      <Box sx={{ width: 1, maxWidth: 1200 }}>
        <SearchBoxField TextFieldEndAdornment={<FilterButton onToggle={() => undefined} />} />
      </Box>
      <Box sx={{ width: 1, pr: (theme) => ({ lg: `calc(300px + ${theme.spacing(1)})` }) }}>
        <SermonsHeading>Loading...</SermonsHeading>
        <List sx={sermonListSx}>
          <SermonRowsLoading hidden={hiddenSermonIds} />
        </List>
      </Box>
    </Stack>
  );
}

function MobileFilterDrawer({ show }: { show: boolean }) {
  return (
    <Stack sx={{ display: { xs: 'block', lg: 'none' } }} style={{ gridArea: 'filters' }}>
      <AnimateHeight duration={250} height={show ? 'auto' : 0}>
        <AdminSermonFilters />
      </AnimateHeight>
    </Stack>
  );
}

const SearchableAdminSermonList: FunctionComponent<{ hiddenSermonIds?: string[] }> = ({ hiddenSermonIds = [] }) => {
  const { user } = useAuth();
  const {
    searchClient,
    loading: searchClientLoading,
    resume,
    error: searchClientError,
    accessDenied,
    sermonSearchRevision,
  } = useAlgoliaSearch();
  const theme = useTheme();
  const useMobileFilters = useMediaQuery(theme.breakpoints.down('lg'));
  const { anchor, returnToStart } = useResultsStart();
  const [showFilters, setShowFilters] = useState<boolean>(false);
  // A new viewer or upload revision starts a new search view. Restore only the
  // visible search controls, for this screen and this exact viewer.
  const savedSearch = useRef<{ scope: string; state: ComponentProps<typeof InstantSearch>['initialUiState'] } | null>(
    null
  );

  if (!user) {
    throw new Error('User not found');
  }
  if (!user.role || user.role === 'user') {
    throw new Error('User is not an admin or uploader');
  }

  useEffect(() => {
    if (searchClientError && !searchClient) milestone('sermons', 'error', 'error');
    if (searchClient) phase('search_client');
  }, [searchClient, searchClientError]);

  const scope = JSON.stringify([user.uid, user.role, sermonSearchRevision]);
  const handleFilterToggle = useCallback(() => setShowFilters((prev) => !prev), []);

  const search = useMemo(() => ({ scope, ...createResumableSearchClient(resume) }), [scope, resume]);
  // Scopes whose view has had a client. Only those have content worth keeping.
  const [openedScope, setOpenedScope] = useState<string>();
  const [started, setStarted] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  useLayoutEffect(() => {
    if (search.attach(searchClient)) setRefreshKey((key) => key + 1);
    if (searchClient) setOpenedScope(search.scope);
  }, [search, searchClient]);
  const opened = openedScope === scope;
  const closed = accessDenied || (!searchClient && !opened && (Boolean(searchClientError) || !searchClientLoading));

  return (
    <>
      {!closed ? (
        <>
          {searchClientError && !searchClient && (
            <Alert severity="warning" sx={{ mb: 1 }}>
              Search could not reconnect. The sermons below still update. {searchClientError}
            </Alert>
          )}
          {!started && <StartingList hiddenSermonIds={hiddenSermonIds} />}
          <InstantSearch
            key={scope}
            initialUiState={savedSearch.current?.scope === scope ? savedSearch.current.state : undefined}
            onStateChange={({ uiState, setUiState }) => {
              const { query, refinementList, page, sortBy } = uiState.sermons ?? {};
              savedSearch.current = { scope, state: { sermons: { query, refinementList, page, sortBy } } };
              setUiState(uiState);
            }}
            searchClient={search.client}
            indexName="sermons"
            stalledSearchDelay={400}
            future={{ preserveSharedStateOnUnmount: true }}
          >
            <Started onChange={setStarted} />
            {/* Cards use server-verified Firestore documents. Only rank, identity and
              revision are needed to reconcile search hits and pending uploads. */}
            <Configure
              attributesToRetrieve={['id', 'objectID', 'editedAtMillis', 'createdAtMillis']}
              attributesToHighlight={[]}
              attributesToSnippet={[]}
              maxValuesPerFacet={25}
            />
            <Stack
              {...anchor}
              aria-label="Sermon results"
              justifyContent="center"
              alignItems="center"
              gap={{ xs: 0.5, sm: 1 }}
            >
              <MobileFilterSection onToggle={handleFilterToggle} />
              <Box
                display="grid"
                gridTemplateAreas={{ xs: `"filters" "results"`, lg: `"results filters"` }}
                gridTemplateColumns={{ xs: '1fr', lg: '1fr 300px' }}
                width={1}
                minWidth={0}
                columnGap={{ lg: 1 }}
              >
                <SearchResultSermonList gridArea="results" hiddenSermonIds={hiddenSermonIds} refreshKey={refreshKey} />
                {useMobileFilters ? <MobileFilterDrawer show={showFilters} /> : <AdminSermonFilters />}
              </Box>
              <CustomPagination onNavigate={returnToStart} />
            </Stack>
          </InstantSearch>
        </>
      ) : (
        <Stack
          py={3}
          width={1}
          sx={{ overflowWrap: 'anywhere' }}
          display="flex"
          justifyContent="center"
          alignItems="center"
        >
          <Typography variant="h6">
            {searchClientError || accessDenied ? 'Search unavailable' : 'Search paused'}
          </Typography>
          {searchClientError ? (
            <Typography color="error">{searchClientError}</Typography>
          ) : (
            <Button onClick={resume}>Resume search</Button>
          )}
        </Stack>
      )}
    </>
  );
};

export default SearchableAdminSermonList;
