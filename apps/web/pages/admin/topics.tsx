import { reloadPage, usePullRefresh } from '../../components/PullToRefresh';
import { pageWithin, urlPage, urlRows, urlSort, urlText, useTypedSearch, useUrlState } from '../../hooks/useUrlState';
import { ChangeEvent, useCallback, useDeferredValue, useEffect, useMemo } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { useCollectionData } from 'react-firebase-hooks/firestore';
import firestore, { collection, query, orderBy } from '../../firebase/firestore';
import AppLayout from '../../layout/AppLayout';
import TopicTable from '../../components/TopicTable';
import useAuth from '../../context/user/UserContext';
import { Order } from '../../context/types';
import { topicConverter, Topic } from '../../types/Topic';

const urlSpec = {
  q: urlText,
  sort: urlSort<keyof Topic>(['title', 'itemsCount'], { field: 'title', order: 'asc' }),
  page: urlPage,
  rows: urlRows,
};
const AdminTopics = () => {
  const topicsQuery = useMemo(
    () => query(collection(firestore, 'topics').withConverter(topicConverter), orderBy('title')),
    []
  );
  const [topics, loading, error] = useCollectionData(topicsQuery);
  const [view, setView] = useUrlState(urlSpec);
  const { page, rows: rowsPerPage } = view;
  const { field: sortProperty, order: sortOrder } = view.sort;
  const commitSearch = useCallback((q: string) => setView({ q, page: 0 }), [setView]);
  const [searchValue, setSearchValue] = useTypedSearch(view.q, commitSearch);
  const deferredSearchValue = useDeferredValue(view.q);

  const filteredTopics = useMemo(() => {
    const normalizedSearchValue = deferredSearchValue.trim().toLowerCase();
    const visibleTopics = normalizedSearchValue
      ? (topics ?? []).filter((topic) => topic.title.toLowerCase().includes(normalizedSearchValue))
      : topics ?? [];

    return [...visibleTopics].sort((leftTopic, rightTopic) => {
      const leftValue = leftTopic[sortProperty];
      const rightValue = rightTopic[sortProperty];

      if (typeof leftValue === 'number' && typeof rightValue === 'number') {
        return sortOrder === 'asc' ? leftValue - rightValue : rightValue - leftValue;
      }

      const normalizedLeft = String(leftValue ?? '').toLowerCase();
      const normalizedRight = String(rightValue ?? '').toLowerCase();
      const comparison = normalizedLeft.localeCompare(normalizedRight);
      return sortOrder === 'asc' ? comparison : -comparison;
    });
  }, [deferredSearchValue, sortOrder, sortProperty, topics]);

  // A saved page can be past the end after rows were removed.
  useEffect(() => {
    if (filteredTopics.length && page !== pageWithin(page, rowsPerPage, filteredTopics.length))
      setView({ page: pageWithin(page, rowsPerPage, filteredTopics.length) });
  }, [page, rowsPerPage, setView, filteredTopics.length]);

  const paginatedTopics = useMemo(
    () => filteredTopics.slice(page * rowsPerPage, page * rowsPerPage + rowsPerPage),
    [filteredTopics, page, rowsPerPage]
  );

  const handleSort = async (property: keyof Topic, order: Order) => {
    setView({ sort: { field: property, order }, page: 0 });
  };

  usePullRefresh(reloadPage);

  const handlePageChange = async (newPage: number) => {
    setView({ page: newPage });
  };

  const handleChangeRowsPerPage = async (event: ChangeEvent<HTMLInputElement>) => {
    setView({ rows: parseInt(event.target.value, 10), page: 0 });
  };

  return (
    <Box sx={{ maxWidth: 1200, mx: 'auto', width: '100%' }}>
      {error ? (
        <Box sx={{ textAlign: 'center', py: 4 }}>
          <Typography color="error">{`Error: ${error.message}`}</Typography>
        </Box>
      ) : (
        <TopicTable
          topics={paginatedTopics}
          page={page}
          rowsPerPage={rowsPerPage}
          totalTopics={filteredTopics.length}
          sortOrder={sortOrder}
          sortProperty={sortProperty}
          searchValue={searchValue}
          loading={loading}
          handlePageChange={handlePageChange}
          handleChangeRowsPerPage={handleChangeRowsPerPage}
          handleSort={handleSort}
          onSearchChange={setSearchValue}
        />
      )}
    </Box>
  );
};

const ProtectedAdminTopics = () => {
  const { user } = useAuth();

  if (!user?.isAdmin()) {
    return null;
  }

  return <AdminTopics />;
};

ProtectedAdminTopics.PageLayout = AppLayout;

export default ProtectedAdminTopics;
