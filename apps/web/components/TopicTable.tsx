import { pageWithin } from '../hooks/useUrlState';
import { useResultsStart } from '../hooks/useResultsStart';
import {
  DirectoryRows,
  DirectoryRow,
  DirectorySort,
  DirectoryToolbar,
  paginationStyles,
  useCompactDirectory,
} from './Directory';
import { ChangeEvent, MouseEvent } from 'react';
import Link from '../routing/Link';
import Image from './Image';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import LinearProgress from '@mui/material/LinearProgress';
import MuiLink from '@mui/material/Link';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import Typography from '@mui/material/Typography';
import CircularProgress from '@mui/material/CircularProgress';
import { visuallyHidden } from '@mui/utils';
import { Order } from '../context/types';
import { Topic } from '../types/Topic';

interface HeadCell {
  id: keyof Topic | 'images';
  label: string;
  width: string;
}

const headCells: readonly HeadCell[] = [
  { id: 'title', label: 'Title', width: '34%' },
  { id: 'itemsCount', label: 'Items', width: '14%' },
  { id: 'listId', label: 'List', width: '24%' },
  { id: 'images', label: 'Images', width: '28%' },
];

interface TopicTableProps {
  topics: Topic[];
  page: number;
  rowsPerPage: number;
  totalTopics: number;
  sortOrder: Order;
  sortProperty: keyof Topic;
  searchValue: string;
  loading?: boolean;
  handlePageChange: (newPage: number) => void;
  handleChangeRowsPerPage: (event: ChangeEvent<HTMLInputElement>) => Promise<void>;
  handleSort: (property: keyof Topic, order: Order) => Promise<void>;
  onSearchChange: (value: string) => void;
}

const TopicTableHead = ({
  order,
  orderBy,
  onRequestSort,
}: {
  order: Order;
  orderBy: string;
  onRequestSort: (event: MouseEvent<HTMLElement>, property: keyof Topic) => void;
}) => {
  const createSortHandler = (property: keyof Topic) => (event: MouseEvent<HTMLElement>) => {
    onRequestSort(event, property);
  };

  return (
    <TableHead>
      <TableRow>
        {headCells.map((headCell) =>
          headCell.id === 'title' || headCell.id === 'itemsCount' ? (
            <TableCell
              key={headCell.id}
              align="center"
              sortDirection={orderBy === headCell.id ? order : false}
              sx={{ width: headCell.width }}
            >
              <TableSortLabel
                active={orderBy === headCell.id}
                direction={orderBy === headCell.id ? order : 'asc'}
                hideSortIcon={false}
                onClick={createSortHandler(headCell.id)}
              >
                {headCell.label}
                {orderBy === headCell.id ? (
                  <Box component="span" sx={visuallyHidden}>
                    {order === 'desc' ? 'sorted descending' : 'sorted ascending'}
                  </Box>
                ) : null}
              </TableSortLabel>
            </TableCell>
          ) : (
            <TableCell key={headCell.id} align="center" sx={{ width: headCell.width }}>
              {headCell.label}
            </TableCell>
          )
        )}
      </TableRow>
    </TableHead>
  );
};

const TopicTable = ({
  topics,
  page,
  rowsPerPage,
  totalTopics,
  sortOrder,
  sortProperty,
  searchValue,
  loading = false,
  handlePageChange,
  handleChangeRowsPerPage,
  handleSort,
  onSearchChange,
}: TopicTableProps) => {
  const { anchor, returnToStart } = useResultsStart();
  const compact = useCompactDirectory();
  const showInitialLoadingState = loading && topics.length === 0;
  const showBackgroundLoadingState = loading && topics.length > 0;

  const handleRequestSort = async (_: MouseEvent<HTMLElement>, property: keyof Topic) => {
    const nextOrder =
      sortProperty === property ? (sortOrder === 'asc' ? 'desc' : 'asc') : property === 'itemsCount' ? 'desc' : 'asc';
    await handleSort(property, nextOrder);
  };

  return (
    <Box width={1} display="flex" justifyContent="center">
      <Card {...anchor} aria-labelledby="tableTitle" sx={{ width: 1 }}>
        <DirectoryToolbar title="Topics" search={searchValue} onSearch={onSearchChange} />
        <Box position="relative">
          {showBackgroundLoadingState ? (
            <LinearProgress
              sx={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                zIndex: 2,
                pointerEvents: 'none',
              }}
            />
          ) : null}
          {compact ? (
            <>
              <DirectorySort
                options={[
                  { id: 'title', label: 'Title' },
                  { id: 'itemsCount', label: 'Items' },
                ]}
                field={sortProperty}
                order={sortOrder}
                onChange={handleSort}
              />
              <DirectoryRows
                loading={showInitialLoadingState}
                empty={searchValue ? 'No topics found matching the current filters' : 'No topics found'}
              >
                {topics.map((topic) => (
                  <DirectoryRow
                    key={topic.id}
                    title={topic.title}
                    images={topic.images}
                    subtitle={
                      <>
                        {topic.itemsCount} {topic.itemsCount === 1 ? 'item' : 'items'} ·{' '}
                        {topic.listId ? (
                          <MuiLink component={Link} href={'/admin/lists/' + topic.listId} underline="hover">
                            View list
                          </MuiLink>
                        ) : (
                          'No list'
                        )}
                      </>
                    }
                    details={topic.listId ? 'List ID · ' + topic.listId : undefined}
                  />
                ))}
              </DirectoryRows>
            </>
          ) : (
            <TableContainer>
              <Table sx={{ minWidth: 760, tableLayout: 'fixed' }} aria-labelledby="tableTitle" size="medium">
                <TopicTableHead order={sortOrder} orderBy={sortProperty} onRequestSort={handleRequestSort} />
                <TableBody>
                  {showInitialLoadingState ? (
                    <TableRow>
                      <TableCell colSpan={4} align="center">
                        <Box display="flex" justifyContent="center" py={4}>
                          <CircularProgress />
                        </Box>
                      </TableCell>
                    </TableRow>
                  ) : topics.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} align="center">
                        <Typography color="text.secondary" py={4}>
                          {searchValue ? `No topics found matching "${searchValue}"` : 'No topics found'}
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    topics.map((topic) => (
                      <TableRow key={topic.id}>
                        <TableCell
                          align="center"
                          sx={{
                            width: headCells[0].width,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {topic.title}
                        </TableCell>
                        <TableCell align="center" sx={{ width: headCells[1].width }}>
                          {topic.itemsCount}
                        </TableCell>
                        <TableCell
                          align="center"
                          sx={{
                            width: headCells[2].width,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {topic.listId ? (
                            <MuiLink
                              component={Link}
                              href={`/admin/lists/${topic.listId}`}
                              underline="hover"
                              sx={{ fontWeight: 500 }}
                            >
                              {topic.listId}
                            </MuiLink>
                          ) : (
                            'No list'
                          )}
                        </TableCell>
                        <TableCell sx={{ width: headCells[3].width }}>
                          <Box display="flex" justifyContent="center" gap={1}>
                            {['square', 'wide', 'banner'].map((type, index) => {
                              const image = topic.images?.find((candidate) => candidate.type === type);
                              return (
                                <Box
                                  key={image?.id || `${topic.id}-${type}-${index}`}
                                  sx={{
                                    borderRadius: 1,
                                    overflow: 'hidden',
                                    position: 'relative',
                                    width: 44,
                                    height: 44,
                                    bgcolor: image?.averageColorHex || 'background.default',
                                    border: '1px solid',
                                    borderColor: 'divider',
                                  }}
                                >
                                  {image && (
                                    <Image
                                      src={image.downloadLink}
                                      image={image}
                                      alt={`Image of ${image.name}`}
                                      width={44}
                                      height={44}
                                      style={{ objectFit: 'contain' }}
                                    />
                                  )}
                                </Box>
                              );
                            })}
                          </Box>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </Box>
        <TablePagination
          labelRowsPerPage="Rows"
          sx={paginationStyles}
          rowsPerPageOptions={[25, 50, 100]}
          component="div"
          count={totalTopics}
          rowsPerPage={rowsPerPage}
          page={pageWithin(page, rowsPerPage, totalTopics)}
          onPageChange={(_, newPage) => {
            handlePageChange(newPage);
            returnToStart();
          }}
          onRowsPerPageChange={(event: ChangeEvent<HTMLInputElement>) => {
            void handleChangeRowsPerPage(event);
            returnToStart();
          }}
        />
      </Card>
    </Box>
  );
};

export default TopicTable;
